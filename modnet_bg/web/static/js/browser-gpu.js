/* One GPU worker per tab. A local batch processes files in order to bound
   texture memory. Terminating the worker also cancels shader compilation. */
(() => {
  "use strict";
  let worker, idle;
  const MiB = 1024 * 1024;

  function supported() {
    if (!globalThis.Worker || !globalThis.OffscreenCanvas || !globalThis.createImageBitmap) return false;
    try {
      const gl = new OffscreenCanvas(1, 1).getContext("webgl2", { failIfMajorPerformanceCaveat: true });
      if (!gl) return false;
      const available = !!gl.getExtension("EXT_color_buffer_float");
      gl.getExtension("WEBGL_lose_context")?.loseContext();
      return available;
    } catch {
      return false;
    }
  }

  function release() {
    worker?.terminate();
    worker = null;
    clearTimeout(idle);
  }

  function request(payload, signal) {
    signal.throwIfAborted();
    clearTimeout(idle);
    worker ??= new Worker("/static/js/gpu-worker.js", { type: "module" });
    return new Promise((resolve, reject) => {
      const abort = () => finish(signal.reason);
      const timeout = setTimeout(() => finish(new Error("Browser GPU timed out.")), 90000);
      function finish(error, response) {
        clearTimeout(timeout);
        signal.removeEventListener("abort", abort);
        worker.onmessage = worker.onerror = worker.onmessageerror = null;
        if (error) {
          release();
          reject(error);
        } else {
          idle = setTimeout(release, 120000);
          resolve(response);
        }
      }
      signal.addEventListener("abort", abort, { once: true });
      worker.onmessage = ({ data }) => finish(data.error && new Error(data.error), data);
      worker.onerror = worker.onmessageerror = () => finish(new Error("Could not start WebGL 2."));
      try {
        worker.postMessage(payload, payload.data ? [payload.data.buffer] : []);
      } catch (error) {
        finish(error);
      }
    });
  }

  // Only send formats that can be handled without dropping animation frames
  // to the still decoder. The server supports additional image containers.
  async function still(file, limits) {
    if (!file || file.size > limits.max_image_mb * MiB) throw new Error("Choose a smaller still image.");
    const head = new Uint8Array(await file.slice(0, 32).arrayBuffer());
    const ascii = (start, n) => String.fromCharCode(...head.subarray(start, start + n));
    const png = head[0] === 137 && ascii(1, 3) === "PNG";
    const webp = ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP";
    if (png) {
      // The APNG animation control chunk must precede the first image data.
      const view = new DataView(await file.arrayBuffer());
      let p = 8;
      while (p + 12 <= view.byteLength) {
        const chunk = view.getUint32(p + 4);
        if (chunk === 0x49444154) break; // IDAT
        if (chunk === 0x6163544c) throw new Error("Animated PNG requires server processing.");
        p += 12 + view.getUint32(p);
      }
    } else if (webp && ascii(12, 4) === "VP8X" && (head[20] & 2)) {
      throw new Error("Animated WebP requires server processing.");
    } else if (!webp && ascii(0, 2) !== "BM" && !(head[0] === 255 && head[1] === 216)) {
      throw new Error("Choose a still JPEG, PNG, WebP or BMP for WebGL.");
    }
    const bitmap = await createImageBitmap(file);
    if (bitmap.width * bitmap.height > limits.max_image_pixels ||
        Math.max(bitmap.width, bitmap.height) > 16384) {
      bitmap.close();
      throw new Error("Image dimensions exceed the limit.");
    }
    return bitmap;
  }

  function cover(ctx, background, width, height) {
    const scale = Math.max(width / background.width, height / background.height);
    const w = background.width * scale;
    const h = background.height * scale;
    ctx.drawImage(background, (width - w) / 2, (height - h) / 2, w, h);
  }

  // Compose at original resolution, independently of the model input size.
  // All modes share the same implementation for camera frames and files.
  function compose(output, source, mask, options) {
    const { width, height } = source;
    if (output.width !== width) output.width = width;
    if (output.height !== height) output.height = height;
    const ctx = output.getContext("2d");
    ctx.save();
    try {
      ctx.clearRect(0, 0, width, height);
      if (options.mode === "matte") {
        ctx.fillStyle = "#fff";
        ctx.fillRect(0, 0, width, height);
      } else {
        ctx.drawImage(source, 0, 0);
      }
      ctx.globalCompositeOperation = "destination-in";
      ctx.drawImage(mask, 0, 0, width, height);
      ctx.globalCompositeOperation = "destination-over";
      if (options.mode === "color" || options.mode === "matte") {
        ctx.fillStyle = options.mode === "matte" ? "#000" : options.color;
        ctx.fillRect(0, 0, width, height);
      } else if (options.mode === "image") {
        cover(ctx, options.background, width, height);
      } else if (options.mode === "blur") {
        if (!("filter" in ctx)) throw new Error("Blur is unavailable in this browser.");
        const radius = +options.blur;
        ctx.filter = "blur(" + radius + "px)";
        ctx.drawImage(source, -radius, -radius, width + 2 * radius, height + 2 * radius);
        ctx.filter = "none";
        ctx.drawImage(source, 0, 0);
      }
    } finally {
      ctx.restore();
    }
    return output;
  }

  async function renderer(options, key, edge, signal, output = document.createElement("canvas")) {
    await request({ key }, signal);
    const sample = document.createElement("canvas");
    const ctx = sample.getContext("2d", { willReadFrequently: true });
    return async source => {
      const scale = edge / Math.max(source.width, source.height);
      const align = n => Math.max(32, Math.round(n * scale / 32) * 32);
      const width = align(source.width), height = align(source.height);
      if (sample.width !== width) sample.width = width;
      if (sample.height !== height) sample.height = height;
      ctx.clearRect(0, 0, width, height);
      ctx.drawImage(source, 0, 0, width, height);
      const { data } = ctx.getImageData(0, 0, width, height);
      const { mask } = await request({ width, height, data }, signal);
      signal.throwIfAborted();
      ctx.putImageData(new ImageData(mask, width, height), 0, 0);
      return compose(output, source, sample, options);
    };
  }

  async function process(file, video, options, signal, progress) {
    const { mode, limits } = options;
    let original;
    try {
      if (!video) original = await still(file, limits);
      if (mode === "image") options.background = await still(options.backgroundFile, limits);
      signal.throwIfAborted();
      progress("Preparing MODNet · WebGL", 0);
      const render = await renderer(options, "photographic", video ? 384 : 512, signal);
      progress("Warming up WebGL…", 0);
      let blob;
      if (video) {
        const { processVideo } = await import("./local-video.js");
        blob = await processVideo(file, render, {
          mode, limits, signal, onProgress: fraction => progress("Processing video · WebGL", fraction),
        });
      } else {
        const output = await render(original);
        progress("Encoding PNG · WebGL", 0.9);
        blob = await new Promise(resolve => output.toBlob(resolve, "image/png"));
        if (!blob) throw new Error("Could not encode the image.");
      }
      signal.throwIfAborted();
      const stem = file.name.replace(/\.[^.]+$/, "").replace(/[^a-z0-9 _-]/gi, "_").slice(0, 120);
      return {
        status: "done", device_used: "WebGL", progress: 1, kind: video ? "video" : "image",
        result_name: (stem || "result") + "." + blob.type.split("/")[1],
        url: URL.createObjectURL(blob), expires_in: limits.job_ttl_seconds,
      };
    } finally {
      original?.close();
      options.background?.close();
    }
  }

  window.BrowserGPU = { supported: supported(), process, renderer, compose, still };
})();
