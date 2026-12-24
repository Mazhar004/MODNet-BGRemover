"""Prepare both model files before the Docker server accepts work."""

import logging
import os
import sys

from .config import load_settings
from .errors import WeightsError
from .weights import WEIGHTS, resolve_checkpoint


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    settings = load_settings()
    for key in WEIGHTS:
        try:
            path = resolve_checkpoint(settings, key)
        except WeightsError as exc:
            raise SystemExit(f"Model setup failed: {exc}") from exc
        logging.info("Verified %s", path)


if __name__ == "__main__":
    os.umask(0o077)
    main()
    if len(sys.argv) > 1:
        # Replace PID 1 so Docker stop reaches Gunicorn directly.
        os.execv(sys.executable, [sys.executable, "-m", *sys.argv[1:]])  # noqa: S606
