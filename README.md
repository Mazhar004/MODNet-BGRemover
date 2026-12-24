# MODNet Background Remover

Remove backgrounds from photos, videos and live camera frames in a web browser.
MODNet works best on people. With the default Docker setup, Auto tries your
browser's WebGL 2 GPU first and can send media to the local server for processing.
Select **Browser GPU · WebGL** to keep files and camera frames in the browser
even if processing fails. The standard Docker image supports this without GPU
passthrough.

![MODNet editor comparing a portrait with its transparent cutout](docs/images/editor.webp)

[See a completed batch](docs/images/batch.webp) · [See live video processing](docs/images/live-preview.webp)

<details>
<summary>Sample portraits and transparent cutouts</summary>

| Original | MODNet cutout |
| --- | --- |
| ![Portrait in the mountains](modnet_bg/web/static/examples/portrait.jpg) | ![Alpine portrait with the background removed](modnet_bg/web/static/examples/portrait.webp) |
| ![Portrait in sunlight](modnet_bg/web/static/examples/sunny.jpg) | ![Sunlit portrait with the background removed](modnet_bg/web/static/examples/sunny.webp) |

</details>

Try either portrait or the [four-second coastal video](modnet_bg/web/static/examples/coast.mp4)
directly in the editor. All three samples ship with the app.

## Start with Docker

Install Docker Desktop or Docker Engine with Compose v2. In the repository
directory, run this command and open **[localhost:8080](http://localhost:8080)**
when the service is healthy.

```sh
docker compose up --build -d --wait
```

The first build downloads Python and the CPU runtime. On startup the container
downloads two MODNet checkpoints (about 53 MB total), checks their SHA-256
digests and loads the photo model. Compose keeps the verified files in a named
volume across restarts. You don't need Python, a GPU, an API key or a manual
model download.

- To see startup progress, run `docker compose logs -f web`.
- If port 8080 is busy, run `MODNET_PORT=8081 docker compose up --build -d --wait`
  and open [localhost:8081](http://localhost:8081).
- To stop the service and keep the model cache, run `docker compose down`.

### Use plain Docker

Build the local image once from this checkout. Then the same `docker run`
command starts the web app and prepares the models whenever needed.

```sh
docker build -t modnet-bgremover:cpu .
docker run --rm -p 127.0.0.1:8080:8000 -v modnet-models:/weights modnet-bgremover:cpu
```

Open [localhost:8080](http://localhost:8080). Press Ctrl+C to stop. Use one
startup method at a time. Plain Docker and Compose use separate named caches.

## Process a batch

1. Drop up to 100 files onto the page, click **Choose files**, or click a photo
   or video under **Try a sample**. Combine photos and videos in the same queue.
   **Add files** lets you extend it.
2. Choose **Transparent**, **Color**, **Blur**, **Image** (a replacement
   background) or **Matte** (a grayscale mask). For a solid color, pick a swatch
   or enter a six-digit hex value. Set **Processing device** to override Auto.
3. Click **Remove background** or **Process … files**. Keep the tab open.
   The queue shows progress and the device used for each file. You can cancel
   individual jobs and retry errors. Changing a setting makes the files
   available to process again. If a replacement fails, the earlier download
   stays available until it expires.
4. Select a finished file. Switch between **Original**, **Compare** and
   **Result** or expand the preview. Drag the divider or focus it and use
   Left, Right, Home or End. Use **+** and **−** to zoom, click the percentage
   for actual size, or choose **Fit to screen**. Video comparisons loop silently. Choose
   **Original** or **Result** to pause, seek or unmute the selected video.
5. Download an individual result or use **Download ZIP** for two or more
   completed files. If their combined size exceeds 512 MiB, download them
   individually. Expired files are excluded from the ZIP. Click **Retry**
   to process one again.

The sample portraits use saved MODNet cutouts for instant previews. Add a sample
to the queue and process it to create a download on the selected device.
On wide screens the queue moves beside the preview when it contains multiple
files. The theme follows your system until you choose light or dark in the
toolbar. The browser remembers that choice when local storage is available.

The page announces completion and shows counts of successes, failures and
cancellations. For desktop notifications, turn on **Notify when done** and
allow the browser prompt. This is optional and lasts for the current tab.
If the browser blocks notifications, the in-page message still works.

## Live camera and video preview

1. Choose a background and processing device on the main screen. For **Image**,
   select a still JPEG, PNG, WebP or BMP first.
2. Open **Live camera**. Choose **Start camera** and allow video access.
   To try it without camera access, choose **Try sample** for the coastal clip
   or **Preview video** to loop your own muted video.
   Camera access requires localhost or HTTPS. The app never requests a microphone.
3. Wait for the webcam model to warm up. The preview shows the device and
   measured frames per second. It processes one frame at a time, skipping
   intermediate frames on slower devices. Preview resolution is capped at
   1,280 pixels on the long side.
4. Click **Save PNG** during playback or after **Stop**. Hiding the tab or
   closing the dialog also stops the camera. For a complete processed video,
   add the original clip to the batch queue and download the finished file.

### Supported media

| Input | Default limits | Download |
| --- | --- | --- |
| JPEG, PNG, WebP, BMP, TIFF, still GIF | 25 MiB, 50 megapixels, 16,384 px per side | PNG |
| MP4, WebM, AVI, MOV, animated GIF, WebP or PNG | 250 MiB, 120 seconds, 120 fps, 8,847,360 pixels per frame, 8,192 px per side | Transparent VP9 WebM, or H.264 MP4 for other modes |

Browser GPU accepts still JPEG, PNG, WebP and BMP, plus MP4, WebM and MOV
when the browser supports the required WebCodecs decoders and encoders.
For TIFF, AVI, GIF and animated images, use Auto or a server device.
Browser video export needs localhost or HTTPS and has an output limit of
256 MiB or the configured video size limit, whichever is lower.
Preview support depends on browser codecs. Transparent WebM is silent.
Local MP4 exports retain the primary audio track when present. If the browser
cannot preserve that track, Auto retries on the server. The server checks
file contents, detects animations and tries to carry over MP4 audio, padding
short tracks with silence. The server upload limit includes any background.

## Choose CPU or GPU

| Processing device | Where the work runs |
| --- | --- |
| **Auto** | Tries WebGL first when available and `MODNET_DEVICE=auto`. Unsupported files, missing codecs or GPU failures can send files or live frames to the server. An explicit server preference makes Auto start on that server device. |
| **Browser GPU · WebGL** | Uses a dedicated worker in this tab. Files and frames stay here, including on failure. No server fallback. |
| **Server · CPU** | Always available. The standard container provides CPU inference. |
| **Server · NVIDIA GPU** or **Server · Apple GPU** | Shown when PyTorch detects CUDA or MPS on the server. |

Browser GPU appears when the browser exposes WebGL 2, float render targets and
OffscreenCanvas. Enable hardware acceleration in the browser if necessary.
The first run fetches about 26 MB of model data from this app per model and
compiles shaders. Files use the photo model. The live preview uses the webcam
model. Keep the tab open while processing. Local jobs run one at a time and
the GPU worker shuts down after two minutes of inactivity.

The server prefers CUDA, then Metal, then CPU when a requested device is
unavailable. Each completed file shows where it was processed. Browser and
server results can share a ZIP. The browser assembles a mixed ZIP locally.

### NVIDIA GPU on Linux

Use a compatible NVIDIA GPU and driver and configure the
[NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html).
Stop the CPU service first because they use the same port.

```sh
docker compose down
docker compose --profile cuda up --build -d --wait web-cuda
```

Open [localhost:8080](http://localhost:8080) and check **Processing device**
for **Server · NVIDIA GPU**. Stop it with `docker compose --profile cuda down`.
The plain Docker equivalent is

```sh
docker build -f Dockerfile.cuda -t modnet-bgremover:cuda .
docker run --rm --gpus all -p 127.0.0.1:8080:8000 -v modnet-models:/weights modnet-bgremover:cuda
```

### Native web server, including Apple GPU on macOS

Use Python 3.12 or 3.13. For server-side Metal acceleration, run the web
server directly on macOS. Linux containers cannot access Metal. You can
still use **Browser GPU · WebGL** with Docker on a Mac.

```sh
python3.13 -m venv .venv
. .venv/bin/activate
python -m pip install .
python -m modnet_bg
```

Open [localhost:8000](http://localhost:8000). Native startup loads each model
on first use. Run `python -m modnet_bg.prefetch` to populate the cache in
advance. Use the threaded entry point above on macOS. Forking Gunicorn workers
can break Metal inference after idle periods.

## Models and offline use

The app checks local files first. It downloads missing models over HTTPS
from a [pinned mirror](https://huggingface.co/DavG25/modnet-pretrained-models/tree/903cc06311b3b12071edfa1b42b534e4a31c718a/models)
with a [second mirror](https://github.com/clibdev/MODNet/releases/tag/1.0.0)
as fallback. Only the two checksums in [weights.py](modnet_bg/weights.py)
are accepted. Checkpoints are read without executing pickle instructions.

To run offline, build the image and fill the cache while online, or place
both files in the repository's `weights/` directory, which Compose mounts
read-only. Then run `MODNET_OFFLINE=1 docker compose up -d --wait`.

```text
weights/modnet_photographic_portrait_matting.ckpt
weights/modnet_webcam_portrait_matting.ckpt
```

If startup fails, check `docker compose logs web` for network, checksum or
permission errors. A corrupt local file is rejected. Replace it with a verified
copy or remove the damaged file and start online again. A writable custom
Docker cache must be accessible to UID 10001.

## Settings

Compose passes through the following environment variables. For example,
`MODNET_DEVICE=cpu MODNET_MAX_WORKERS=1 docker compose up -d --wait` reduces
parallel memory use. For plain Docker, use `-e NAME=value` before the image name.

| Variable | Default | Purpose |
| --- | --- | --- |
| `MODNET_PORT` | `8080` | Compose host port. Native runs use `PORT` (8000). |
| `MODNET_DEVICE` | `auto` | With `auto`, try WebGL first. Set `cuda`, `mps` or `cpu` to default to server inference. The browser selector can override this. |
| `MODNET_OFFLINE` | `0` | Set to `1` to disable model downloads. |
| `MODNET_WEIGHTS_URL_PHOTOGRAPHIC`, `MODNET_WEIGHTS_URL_WEBCAM` | built-in mirrors | Override a model source with a direct HTTPS URL. Digest checks still apply. |
| `MODNET_MAX_IMAGE_MB`, `MODNET_MAX_IMAGE_PIXELS` | `25`, `50000000` | Still image limits. |
| `MODNET_MAX_VIDEO_MB`, `MODNET_MAX_VIDEO_SECONDS` | `250`, `120` | Video limits. |
| `MODNET_MAX_WORKERS` | `2` | Parallel background jobs, between 1 and 16. |
| `MODNET_JOB_TTL_SECONDS` | `3600` | Retention after completion, in seconds. |
| `MODNET_TRUSTED_HOSTS` | `localhost,127.0.0.1,[::1]` | Comma-separated allowed hostnames. Retain 127.0.0.1 for the container health check. |
| `SECRET_KEY` | random per process | Key for signing browser session cookies. |

Docker sets `MODNET_WEIGHTS_DIR=/weights` for the cache and
`MODNET_DATA_DIR=/data` for temporary media. Native runs use
`~/.cache/modnet-bg` for data and its `weights/` subdirectory for downloads.
Set either variable directly for a native run or custom container.

## Privacy and security

The [CPU image security review](docs/security.md) records the scan results,
remaining advisories and how to repeat the full scan.

- Keep the default loopback binding. This is a local tool with no user accounts.
  A session cookie limits access to jobs, downloads and ZIP files. It is not a
  substitute for authentication on a shared network.
- **Clear all** releases local results and requests deletion of server results. Completed files expire after
  an hour by default, even when the tab is idle. The queue lives in the tab
  and job records live in one server process. Save results before reloading
  the page or restarting the service.
- Containers run unprivileged. Compose drops Linux capabilities. Images
  install hash-locked Python runtime dependencies. CI checks dependencies
  on pull requests, on updates to main and weekly. Trivy checks the CPU image
  for high and critical advisories with published fixes.
- [CVE-2026-137940](https://github.com/advisories/GHSA-rr9w-vmjp-9cg9)
  affects Pillow 13.0.0's optional ImageMath extension. The app never calls
  it. Both Docker builds remove the extension. Native installs retain it.
  CI documents this specific advisory until a fixed wheel is available.
  Rebuild with updated dependencies and base images as patches arrive.
- The Debian 13 base still has advisories without vendor fixes, including
  [CVE-2026-146838](https://security-tracker.debian.org/tracker/CVE-2026-146838).
  Both Docker images set the locale to `C.UTF-8` to avoid the affected
  character sets. This mitigates exposure while a libc update is pending.

## Development

```sh
python -m pip install -e ".[dev]"
python -m pytest
ruff check modnet_bg tests
ruff format --check modnet_bg tests
```

Tests can run without a GPU or model files. Real inference checks require the
photo checkpoint in `weights/`. The headers of `requirements-cpu.txt` and
`requirements-cuda.txt` contain the commands to regenerate the locks.
See [CI](.github/workflows/ci.yml) for the dependency audits and image builds.

The Python package and both containers include the browser bundles. Node.js
is only needed to update or verify them. To rebuild from the lockfile, run

```sh
npm ci --ignore-scripts
npm audit
npm run build
git diff --exit-code -- modnet_bg/web/static/vendor
```

[Browser library notices](modnet_bg/web/static/vendor/LICENSES.txt) cover
TensorFlow.js, Mediabunny, fflate and their bundled dependencies. The WebGL
worker loads only the same-origin `/api/models/photographic` and
`/api/models/webcam` tensor exports. Both come from the verified checkpoints.
The browser needs no external CDN, cloud token or model conversion step.

`GET /health` reports liveness. `GET /api/capabilities` lists server devices and
limits. Keep the session cookie from `GET /` for file uploads, status polling
and downloads. The Docker worker loads the photo model before serving HTTP.

## Credits

[MODNet](https://github.com/ZHKKKe/MODNet) is by Zhanghan Ke and
collaborators. The network and pretrained models are available under
[Apache 2.0](https://github.com/ZHKKKe/MODNet#license). The interface uses a
self-hosted copy of [DM Sans](modnet_bg/web/static/fonts/LICENSE).

### Demo media

The [demo files](modnet_bg/web/static/examples) were generated for this
project from text prompts describing fictional adults. No reference photos
or videos were supplied. The two JPEG portraits were made with Higgsfield
Soul 2. The transparent WebP previews use MODNet masks from those portraits.
The silent H.264 video was generated with Seedance 2.6 through Higgsfield.
`coast.jpg` is a frame from that clip. See
[Higgsfield's guidance on generated content](https://higgsfield.ai/creator-hub/help-center/account/who-owns-my-generations-and-can-i-use-them-commercially)
for its terms and the creator's responsibilities.
