# Security review of the CPU image

On 24 December 2026 at 11:22 UTC, Trivy 0.77.0 scanned an export of the
locally built Linux ARM64 `modnet-bgremover:cpu` image from commit `ba67c4c`.
Docker reported the image digest
`sha256:8cbc8fd14668abe8ae740ac8cf3a287831986cb64c11ec92a347cbc5623197b2`.
The exported configuration ID reported by Trivy was
`sha256:56cfd419d5a650a25041152ed6a6052c84358b4d724c70552a4a7f71732c08ef`.
The image contained CPython 3.13.18 and Debian 13.8 runtime libraries.
Trivy used the advisory database updated at 07:22 UTC that day. A separate
`npm audit` of the locked browser dependencies reported no known vulnerabilities.

| Distinct advisory IDs | Critical | High | Medium | Low | Unknown |
| --- | ---: | ---: | ---: | ---: | ---: |
| Debian packages | 0 | 1 | 12 | 9 | 3 |
| Python packages | 0 | 0 | 1 | 0 | 0 |
| Total | 0 | 1 | 13 | 9 | 3 |

Trivy reported **26 distinct advisories** and listed no fixed versions for
the installed packages. The affected Debian packages included `libc6`,
`libssl3t64`, `libbz2-1.0`, `liblzma5` and the GCC 14 runtime. Several GCC
packages share the same source advisories. A package finding alone does
not establish that the service can trigger the affected code.

## Findings that need follow-up

- **glibc** — The only high finding was [CVE-2026-146838](https://security-tracker.debian.org/tracker/CVE-2026-146838).
  Debian classifies it as minor in Trixie. It affects particular character
  conversions involving CP1255 and CP1258. The container sets
  `LC_ALL=C.UTF-8`. The running interpreter reported the C locale and the
  affected `yi_US` locale was unavailable. Rebuild with a patched Debian
  runtime when available.
- **Pillow** — [CVE-2026-137940](https://github.com/advisories/GHSA-rr9w-vmjp-9cg9)
  was the sole Python finding in the image and in the separate native and
  CUDA dependency audits. The application does not call ImageMath. Both
  Dockerfiles remove its compiled extension and its absence was verified
  in the CPU image. Native installations retain the extension. Update
  Pillow and remove the temporary CI exception when a fixed wheel ships.

## Browser processing

The web app serves pinned JavaScript bundles and both verified model exports
from its own origin. CI runs `npm ci --ignore-scripts`, `npm audit` and a
reproducible rebuild. The content security policy restricts workers to this
origin. Local media uses blob URLs. Model endpoints return only inference
tensors and their layout, with no path or external URL supplied by the client.

Select **Browser GPU · WebGL** for local-only processing. Auto can fall back
to server uploads or a same-origin WebSocket for live frames. The camera
starts only on request and stops when the tab is hidden. File processing
and live preview share a GPU worker, with one inference in flight at a time.

## Recheck a new build

Run the full scan without a severity filter to include open issues that
have no published fix. The CI check separately fails on fixable high or
critical findings in the CPU image.

```sh
docker build --pull -t modnet-bgremover:cpu .
trivy image --scanners vuln modnet-bgremover:cpu
```

This report covers the CPU image on one architecture. The NVIDIA image
requires a separate image scan and a run on compatible hardware. Pinning
dependencies and scanning images complement the local-only deployment
described in the [README](../README.md#privacy-and-security).
