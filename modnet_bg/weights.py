"""Resolve local MODNet checkpoints or download and verify missing ones."""

from __future__ import annotations

import hashlib
import logging
import tempfile
import threading
import time
import urllib.parse
import urllib.request
from dataclasses import dataclass
from http.client import HTTPException
from pathlib import Path
from typing import TYPE_CHECKING

from .errors import WeightsError

if TYPE_CHECKING:
    from .config import Settings

logger = logging.getLogger(__name__)

_CHUNK = 1024 * 1024
_MAX_DOWNLOAD_BYTES = 26_255_603  # Both original checkpoints have this exact length.
_HUGGING_FACE = (
    "https://huggingface.co/DavG25/modnet-pretrained-models/resolve/"
    "903cc06311b3b12071edfa1b42b534e4a31c718a/models"
)
_GITHUB = "https://github.com/clibdev/MODNet/releases/download/1.0.0"


@dataclass(frozen=True)
class WeightSpec:
    key: str
    filename: str
    sha256: str


WEIGHTS: dict[str, WeightSpec] = {
    "photographic": WeightSpec(
        key="photographic",
        filename="modnet_photographic_portrait_matting.ckpt",
        sha256="7c22235f0925deba15d4d63e53afcb654c47055bbcd98f56e393ab2584007ed8",
    ),
    "webcam": WeightSpec(
        key="webcam",
        filename="modnet_webcam_portrait_matting.ckpt",
        sha256="913b82b66558db39b6286c150f809017d7528c872b156eb14333c9c6cb52108b",
    ),
}


# Native first use may start multiple jobs before the first download finishes.
_LOCKS = {key: threading.Lock() for key in WEIGHTS}


def sha256_file(path: Path) -> str:
    with path.open("rb") as handle:
        return hashlib.file_digest(handle, "sha256").hexdigest()


def _verify(path: Path, spec: WeightSpec) -> None:
    if path.stat().st_size > _MAX_DOWNLOAD_BYTES or sha256_file(path) != spec.sha256:
        raise WeightsError(
            f"Checkpoint {spec.filename} failed its checksum. "
            "Remove the damaged file and retry or replace it with the official checkpoint."
        )


class _SecureRedirect(urllib.request.HTTPRedirectHandler):
    """Keep signed CDN redirects on HTTPS as well as the original request."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if urllib.parse.urlsplit(newurl).scheme != "https":
            raise WeightsError("Refusing a model download redirect outside HTTPS.")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _http_get(url: str, dest: Path) -> None:
    """Stream a bounded response. URLs can contain private tokens, so never log them."""
    if urllib.parse.urlsplit(url).scheme != "https":
        raise WeightsError("Refusing to fetch weights outside HTTPS.")

    deadline = time.monotonic() + 180
    opener = urllib.request.build_opener(_SecureRedirect())
    with opener.open(url, timeout=20) as response, dest.open("wb") as handle:
        declared = response.headers.get("Content-Length")
        if declared and int(declared) > _MAX_DOWNLOAD_BYTES:
            raise WeightsError("Checkpoint download exceeds the size limit.")
        while chunk := response.read1(_CHUNK):
            if time.monotonic() > deadline:
                raise TimeoutError("Checkpoint download timed out")
            if handle.tell() + len(chunk) > _MAX_DOWNLOAD_BYTES:
                raise WeightsError("Checkpoint download exceeds the size limit.")
            handle.write(chunk)


def _download(spec: WeightSpec, urls: tuple[str, ...], cache_dir: Path) -> Path:
    cache_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    final = cache_dir / spec.filename
    for attempt, url in enumerate(urls, 1):
        logger.info("Downloading %s (attempt %d/%d)", spec.filename, attempt, len(urls))
        # A unique file on the same filesystem makes replacement atomic even
        # when separate containers share a cold cache.
        with tempfile.NamedTemporaryFile(
            dir=cache_dir, suffix=".part", delete_on_close=False
        ) as handle:
            handle.close()
            partial = Path(handle.name)
            try:
                _http_get(url, partial)
                _verify(partial, spec)
            except (OSError, HTTPException, ValueError, WeightsError) as exc:
                logger.warning("Download of %s failed (%s)", spec.filename, type(exc).__name__)
                if attempt == len(urls):
                    if isinstance(exc, WeightsError):
                        raise
                    # URL errors may include a signed download URL in the traceback.
                    raise WeightsError(
                        f"Could not download {spec.filename}. Check network access or "
                        "provide the file via MODNET_WEIGHTS_DIR."
                    ) from None
                time.sleep(attempt)
            else:
                partial.replace(final)
                return final
    raise WeightsError("No checkpoint download source configured.")


def resolve_weights(
    key: str,
    *,
    search_dirs: list[Path],
    download_url: str | None = None,
    cache_dir: Path | None = None,
    use_mirrors: bool = False,
) -> Path:
    """Prefer local files. Use only a configured override or explicitly enabled mirrors."""
    spec = WEIGHTS.get(key)
    if spec is None:
        raise WeightsError(f"Unknown checkpoint {key!r}. Known: {sorted(WEIGHTS)}")

    with _LOCKS[key]:
        for directory in search_dirs:
            candidate = Path(directory) / spec.filename
            if candidate.is_file():
                _verify(candidate, spec)
                return candidate

        if download_url:
            urls = (download_url, download_url)
        elif use_mirrors:
            urls = (f"{_HUGGING_FACE}/{spec.filename}", f"{_GITHUB}/modnet-{key}.pt")
        else:
            raise WeightsError(
                f"Checkpoint {spec.filename} not found. Place the file in weights/ "
                "or point MODNET_WEIGHTS_DIR at its directory."
            )
        target = cache_dir or (search_dirs[0] if search_dirs else Path.cwd() / "weights")
        return _download(spec, urls, target)


def resolve_checkpoint(settings: Settings, key: str) -> Path:
    """Shared policy for Docker prefetch and on-demand inference."""
    try:
        return resolve_weights(
            key,
            search_dirs=settings.weights_search_dirs,
            cache_dir=settings.weights_cache_dir,
            download_url=None if settings.offline else settings.weights_urls.get(key),
            use_mirrors=not settings.offline,
        )
    except OSError as exc:
        raise WeightsError("Cannot access the model cache. Check directory permissions.") from exc
