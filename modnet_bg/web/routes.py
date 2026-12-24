"""HTTP endpoints."""

from __future__ import annotations

import re
import secrets
import tempfile
import time
import zipfile
from pathlib import Path

from flask import (
    Blueprint,
    Response,
    current_app,
    jsonify,
    render_template,
    request,
    send_file,
    session,
)
from werkzeug.utils import secure_filename

from .. import __version__
from ..compositing import OUTPUT_MODES
from ..device import DEVICE_PREFERENCES, available_devices, resolve_device
from ..errors import BGRemoverError, JobNotFoundError, MediaTooLargeError, WeightsError
from ..media import IMAGE_FORMATS, VIDEO_FORMATS, load_image, sniff
from ..pipeline import ProcessOptions
from ..weights import WEIGHTS

pages = Blueprint("pages", __name__)
api = Blueprint("api", __name__)


class BadRequest(BGRemoverError):
    """Malformed request parameters. -> HTTP 400"""


def _state():
    return current_app.extensions["modnet"]


def _job_response(job):
    payload = job.to_dict()
    if payload["status"] == "done":
        # A relative lifetime also works when the browser and server clocks differ.
        age = time.time() - job.finished_at if job.finished_at else 0
        payload["expires_in"] = max(0, _state()["settings"].job_ttl_seconds - age)
    return jsonify(payload)


def _owner() -> str:
    # Establish the cookie on page load so parallel first uploads share it.
    if "owner" not in session:
        session["owner"] = secrets.token_urlsafe(24)
    return session["owner"]


@pages.route("/")
def index():
    _owner()
    return render_template("index.html", settings=_state()["settings"])


@pages.route("/health")
def health():
    """Liveness only. Must never touch the model."""
    return jsonify(status="ok", version=__version__)


@api.route("/capabilities")
def capabilities():
    settings = _state()["settings"]
    return jsonify(
        devices=available_devices(),
        default_device=resolve_device(settings.device),
        configured_device=settings.device,
        modes=list(OUTPUT_MODES),
        formats={"image": sorted(IMAGE_FORMATS), "video": sorted(VIDEO_FORMATS)},
        limits={
            "max_image_mb": settings.max_image_mb,
            "max_image_pixels": settings.max_image_pixels,
            "max_video_mb": settings.max_video_mb,
            "max_video_seconds": settings.max_video_seconds,
            "job_ttl_seconds": settings.job_ttl_seconds,
        },
    )


@api.get("/models/<key>")
def model(key: str):
    """Only expose converted tensor data for the two verified public models."""
    from ..browser_weights import browser_weights

    if key not in WEIGHTS:
        return jsonify(error="Unknown model."), 404

    state = _state()
    cache = state["browser_weights"]
    # Deduplicate first-use conversion, even across simultaneous tabs.
    with state["export_lock"]:
        if key not in cache:
            try:
                cache[key] = browser_weights(state["settings"], key)
            except WeightsError:
                current_app.logger.exception("Could not prepare the browser model")
                return jsonify(error="Model unavailable. Check the server's model cache."), 503
    response = Response(cache[key], mimetype="application/octet-stream")
    response.cache_control.private = True
    response.cache_control.no_cache = True
    response.set_etag(f"webgl-v1-{WEIGHTS[key].sha256}")
    return response.make_conditional(request)


_HEX_COLOR = re.compile(r"^#(?P<r>[0-9a-fA-F]{2})(?P<g>[0-9a-fA-F]{2})(?P<b>[0-9a-fA-F]{2})$")


def _parse_color(raw: str) -> tuple[int, int, int]:
    match = _HEX_COLOR.match(raw.strip())
    if not match:
        raise BadRequest(f"color must be #rrggbb, got {raw!r}")
    return tuple(int(match.group(c), 16) for c in ("r", "g", "b"))  # type: ignore[return-value]


def _display_stem(filename: str) -> str:
    """A safe stem for the download name. Never used as a path."""
    cleaned = secure_filename(filename or "output")
    return Path(cleaned).stem[:120] or "output"


def _read_options() -> ProcessOptions:
    form = request.form
    device = form.get("device", "auto")
    if device not in DEVICE_PREFERENCES:
        raise BadRequest("Unknown processing device.")
    mode = form.get("mode", "transparent")
    if mode not in OUTPUT_MODES:
        raise BadRequest(f"Unknown mode {mode!r}. Valid: {list(OUTPUT_MODES)}")

    try:
        blur = int(form.get("blur_radius", 24))
    except ValueError as exc:
        raise BadRequest("blur_radius must be an integer") from exc
    if not 1 <= blur <= 100:
        raise BadRequest("blur_radius must be between 1 and 100")

    background = None
    if mode == "image":
        upload = request.files.get("background")
        if upload is None:
            raise BadRequest("mode 'image' requires a background file")
        settings = _state()["settings"]
        raw = upload.read(settings.max_image_bytes + 1)
        if len(raw) > settings.max_image_bytes:
            raise MediaTooLargeError(f"Background exceeds the {settings.max_image_mb} MB limit.")
        if sniff(raw).kind != "image":
            raise BadRequest("Choose a still image for the background.")
        background = load_image(raw, max_pixels=settings.max_image_pixels)

    return ProcessOptions(
        mode=mode,
        color=_parse_color(form.get("color", "#ffffff")),
        background=background,
        blur_radius=blur,
        device=device,
    )


@api.route("/jobs", methods=["POST"])
def create_job():
    state = _state()
    settings, pipeline, registry = state["settings"], state["pipeline"], state["registry"]
    slots = state["slots"]
    if not slots.acquire(blocking=False):
        return jsonify(error="The queue is full. Try again shortly."), 429, {"Retry-After": "3"}

    scratch = None

    def release():
        try:
            if scratch:
                scratch.cleanup()
        finally:
            slots.release()

    try:
        upload = request.files.get("file")
        if upload is None or not upload.filename:
            raise BadRequest("Choose an image or video.")
        options = _read_options()
        data = upload.read()
        info = sniff(data)
        stem = _display_stem(upload.filename)
        if info.kind == "image":
            if len(data) > settings.max_image_bytes:
                raise MediaTooLargeError(f"Image exceeds the {settings.max_image_mb} MB limit.")
            runner = pipeline.image_job(data, options, stem)
        else:
            if len(data) > settings.max_video_bytes:
                raise MediaTooLargeError(f"Video exceeds the {settings.max_video_mb} MB limit.")
            scratch = tempfile.TemporaryDirectory(dir=settings.data_dir)
            source = Path(scratch.name) / f"source.{info.format}"
            source.write_bytes(data)
            runner = pipeline.video_job(source, options, stem)

        job = registry.submit(
            runner,
            kind=info.kind,
            filename=upload.filename[:255],
            owner=_owner(),
            on_finish=release,
        )
    except Exception:
        release()
        raise
    return _job_response(job), 202


@api.route("/jobs/<job_id>")
def job_status(job_id: str):
    return _job_response(_state()["registry"].get(job_id, owner=_owner()))


@api.route("/jobs/<job_id>", methods=["DELETE"])
def job_cancel(job_id: str):
    registry = _state()["registry"]
    if request.args.get("discard") == "1":
        registry.discard(job_id, owner=_owner())
        return "", 204
    return jsonify(registry.cancel(job_id, owner=_owner()).to_dict())


@api.route("/jobs/<job_id>/result")
def job_result(job_id: str):
    job = _state()["registry"].get(job_id, owner=_owner())
    if job.status != "done" or not job.result_path:
        raise JobNotFoundError("Result is not ready.")
    try:
        return send_file(job.result_path, as_attachment=True, download_name=job.result_name)
    except FileNotFoundError as exc:
        raise JobNotFoundError("Result expired.") from exc


@api.route("/jobs/zip", methods=["POST"])
def jobs_zip():
    request.max_content_length = min(request.max_content_length, 16 * 1024)
    payload = request.get_json(silent=True)
    ids = payload.get("ids") if isinstance(payload, dict) else None
    if (
        not isinstance(ids, list)
        or not 1 <= len(ids) <= 100
        or not all(isinstance(value, str) and 1 <= len(value) <= 64 for value in ids)
    ):
        raise BadRequest("Select between 1 and 100 results.")

    state = _state()
    owner = _owner()
    jobs = [state["registry"].get(key, owner=owner) for key in dict.fromkeys(ids)]
    if any(job.status != "done" or not job.result_path for job in jobs):
        raise BadRequest("Wait for the selected jobs to finish.")

    if not state["archives"].acquire(blocking=False):
        return jsonify(error="Another ZIP is downloading. Try again shortly."), 429
    try:
        response = _archive(jobs)
    except Exception:
        state["archives"].release()
        raise
    response.direct_passthrough = False
    response.call_on_close(state["archives"].release)
    return response


def _archive(jobs):
    # PNGs and video are already compressed. Spill to a private temp file so
    # building an archive does not require a second copy of the batch in RAM.
    buffer = tempfile.SpooledTemporaryFile(max_size=8 * 1024**2)
    try:
        total = 0
        with zipfile.ZipFile(buffer, "w") as archive:
            for index, job in enumerate(jobs, 1):
                total += job.result_path.stat().st_size
                if total > 512 * 1024**2:
                    raise MediaTooLargeError("ZIP exceeds 512 MB. Download files individually.")
                archive.write(job.result_path, arcname=f"{index:02d}-{job.result_name}")
        buffer.seek(0)
        return send_file(
            buffer, mimetype="application/zip", as_attachment=True, download_name="backgrounds.zip"
        )
    except FileNotFoundError as exc:
        buffer.close()
        raise JobNotFoundError("One of the results expired.") from exc
    except Exception:
        buffer.close()
        raise
