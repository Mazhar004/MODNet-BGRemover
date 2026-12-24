# CPU build for Linux amd64 and arm64. CUDA has its own build in Dockerfile.cuda.
FROM python:3.13-slim AS builder
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 PIP_NO_CACHE_DIR=1 \
    MODNET_DATA_DIR=/data MODNET_WEIGHTS_DIR=/weights \
    OMP_NUM_THREADS=2 MKL_NUM_THREADS=2
WORKDIR /app

COPY requirements-cpu.txt ./
# CVE-2026-137940 affects Pillow's optional ImageMath extension. No published
# fixed wheel yet. Remove that module in the install layer, before shipping.
RUN python -m pip install --upgrade pip "setuptools>=83" \
 && python -m pip install --only-binary=:all: --require-hashes \
    --find-links https://download.pytorch.org/whl/cpu/torch/ -r requirements-cpu.txt \
 && python -c "from pathlib import Path; import PIL._imagingmath as m; Path(m.__file__).unlink()" \
 && python -m pip check

# Only copy the installed runtime. Leave pip, the shell, OS package manager
# and build tools in the builder. Keep a fixed UID across CPU and CUDA caches.
RUN python -m pip uninstall -y pip \
 && rm -rf /usr/local/lib/python3.13/ensurepip \
 && install -d -o 10001 -g 10001 -m 0700 /runtime/data /runtime/weights /runtime/home/appuser \
 && mkdir /runtime/etc \
 && echo "appuser:x:10001:10001:MODNet:/home/appuser:/sbin/nologin" >/runtime/etc/passwd \
 && echo "appuser:x:10001:" >/runtime/etc/group

# Use the patched CPython from the builder. Include only its extra runtime
# libraries, preserving Debian version information and copyright notices.
RUN set -eu; \
    cd /usr/local/lib/python3.13/lib-dynload; \
    rm -f _curses*.so _dbm*.so _gdbm*.so _tkinter*.so readline*.so _sqlite3*.so _uuid*.so; \
    mkdir -p /runtime/var/lib/dpkg/status.d; \
    for pkg in libbz2-1.0 libffi8 liblzma5; do \
      dpkg-query -s "$pkg" > "/runtime/var/lib/dpkg/status.d/$pkg"; \
      dpkg-query -L "$pkg" | grep -E '/lib/.*\.so\.|/copyright$' \
        | xargs cp -a --parents -t /runtime; \
    done

FROM gcr.io/distroless/cc-debian13:nonroot
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 LC_ALL=C.UTF-8 \
    MODNET_DATA_DIR=/data MODNET_WEIGHTS_DIR=/weights \
    HOME=/home/appuser PYTHONPATH=/app LD_LIBRARY_PATH=/usr/local/lib \
    OMP_NUM_THREADS=2 MKL_NUM_THREADS=2
COPY --from=builder /runtime/ /
COPY --from=builder /usr/local/bin/python3.13 /usr/local/bin/
COPY --from=builder /usr/local/lib/libpython3.13.so.1.0 /usr/local/lib/
COPY --from=builder /usr/local/lib/python3.13/ /usr/local/lib/python3.13/
WORKDIR /app
COPY modnet_bg ./modnet_bg
USER appuser

EXPOSE 8000
HEALTHCHECK --interval=15s --timeout=5s --start-period=180s --retries=3 \
  CMD ["/usr/local/bin/python3.13", "-c", "from urllib.request import urlopen; urlopen('http://127.0.0.1:8000/health', timeout=3).close()"]

# One process owns the in-memory job registry and shares the loaded models.
ENTRYPOINT ["/usr/local/bin/python3.13", "-m", "modnet_bg.prefetch"]
CMD ["gunicorn", "--bind", "0.0.0.0:8000", "--workers", "1", "--threads", "8", \
     "--timeout", "120", "modnet_bg.web:create_ready_app()"]
