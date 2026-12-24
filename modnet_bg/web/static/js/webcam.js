/* Keep one frame in flight. Each mask belongs to the frozen camera frame
   that produced it, even when inference takes longer than a frame interval. */
(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const launcher = $("camera");
  const panel = $("webcam-panel");
  const output = $("webcam-canvas");
  const startButton = $("webcam-start");
  const previewButton = $("webcam-preview");
  const fileInput = $("webcam-file");
  const stopButton = $("webcam-stop");
  const saveButton = $("webcam-save");
  const status = $("webcam-fps");
  const rate = $("webcam-rate");
  const SEND_EDGE = 512;
  let active = null;

  if (!launcher || !panel) return;
  if (!window.createImageBitmap || !panel.showModal) {
    launcher.hidden = true;
    return;
  }
  launcher.hidden = false;
  const hasCamera = !!navigator.mediaDevices?.getUserMedia;

  function clearPreview() {
    output.getContext("2d").clearRect(0, 0, output.width, output.height);
    $("webcam-placeholder").hidden = false;
    saveButton.disabled = true;
  }

  function stop(message = "") {
    const session = active;
    active = null; // Ignore late callbacks, including an outstanding permission prompt.
    if (session) {
      clearTimeout(session.timer);
      session.controller.abort();
      session.video.cancelVideoFrameCallback?.(session.callback);
      cancelAnimationFrame(session.animation);
      session.stream?.getTracks().forEach((track) => track.stop());
      session.video.pause();
      session.video.srcObject = null;
      if (session.url) {
        session.video.removeAttribute("src");
        session.video.load();
        URL.revokeObjectURL(session.url);
      }
      session.options.background?.close();
      session.socket?.close();
    }
    startButton.disabled = !hasCamera;
    previewButton.disabled = false;
    $("webcam-demo").disabled = false;
    stopButton.disabled = true;
    status.textContent = message;
    rate.textContent = "";
  }

  function reset() {
    stop();
    clearPreview();
  }

  function watch(session, timeout) {
    clearTimeout(session.timer);
    session.timer = setTimeout(() => {
      if (session === active) stop("Camera processing timed out. Try starting again.");
    }, timeout);
  }

  function resize(canvas, width, height, edge) {
    const scale = Math.min(1, edge / Math.max(width, height));
    const w = Math.max(1, Math.round(width * scale));
    const h = Math.max(1, Math.round(height * scale));
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
  }

  function rendered(session) {
    if (session !== active) return;
    $("webcam-placeholder").hidden = true;
    saveButton.disabled = false;
    const now = performance.now();
    if (session.lastFrameAt) {
      const fps = 1000 / Math.max(1, now - session.lastFrameAt);
      session.fps = session.fps ? session.fps * 0.8 + fps * 0.2 : fps;
    }
    // Update the measured rate at most once per second.
    if (!session.lastReport || now - session.lastReport >= 1000) {
      if (!session.lastReport) status.textContent = session.label + " · Live";
      rate.textContent = session.fps ? " · " + session.fps.toFixed(1) + " fps" : "";
      session.lastReport = now;
    }
    session.lastFrameAt = now;
    session.inFlight = false;
    watch(session, 30000);
    const next = () => sendFrame(session).catch(() => {
      if (active === session) stop("Could not read the video frame.");
    });
    if (session.video.requestVideoFrameCallback) {
      session.callback = session.video.requestVideoFrameCallback(next);
    } else {
      session.animation = requestAnimationFrame(next);
    }
  }

  async function sendFrame(session) {
    const { video, frame, sample, socket } = session;
    if (active !== session || session.inFlight) return;
    if (!video.videoWidth || !video.videoHeight) return stop("No video frame available.");

    session.inFlight = true;
    // Native first use can include a model download. Later frames should arrive promptly.
    watch(session, session.lastFrameAt ? 30000 : 400000);
    resize(frame, video.videoWidth, video.videoHeight, 1280);
    frame.getContext("2d").drawImage(video, 0, 0, frame.width, frame.height);
    if (session.render) {
      try {
        await session.render(frame);
        rendered(session);
      } catch (error) {
        fallback(session, error);
      }
      return;
    }
    resize(sample, frame.width, frame.height, SEND_EDGE);
    sample.getContext("2d", { willReadFrequently: true })
      .drawImage(frame, 0, 0, sample.width, sample.height);
    sample.toBlob((blob) => {
      if (active !== session || socket.readyState !== WebSocket.OPEN) return;
      if (!blob) return stop("Could not capture the camera frame.");
      socket.send(blob);
    }, "image/jpeg", 0.85);
  }

  function render({ frame, sample, options }, mask) {
    // Convert the grayscale PNG into an alpha channel at inference resolution.
    // Keep the higher resolution source pixels for the preview and PNG download.
    const ctx = sample.getContext("2d");
    ctx.drawImage(mask, 0, 0, sample.width, sample.height);
    const pixels = ctx.getImageData(0, 0, sample.width, sample.height);
    for (let i = 0; i < pixels.data.length; i += 4) {
      pixels.data[i + 3] = pixels.data[i];
    }
    ctx.putImageData(pixels, 0, 0);

    BrowserGPU.compose(output, frame, sample, options);
  }

  async function receive(session, data) {
    if (session !== active) return;
    try {
      if (typeof data === "string") {
        const message = JSON.parse(data);
        if (message.error) return stop(message.error);
        if (!message.ready || session.inFlight) return;
        status.textContent = session.label + " · Preparing the first frame…";
        await sendFrame(session);
      } else {
        if (!session.inFlight) return;
        const mask = await createImageBitmap(data);
        try {
          if (session !== active) return;
          render(session, mask);
        } finally {
          mask.close();
        }
        rendered(session);
      }
    } catch {
      if (session === active) stop("Could not process the camera frame.");
    }
  }

  function connect(session, fallback = false) {
    if (active !== session) return;
    const { device } = session;
    if (device === "webgl") return stop("WebGL failed. No frames sent to the server.");
    session.label = "Server " + (BGR.devices[device] || BGR.state.server);
    if (fallback) session.label += " · Fallback";
    status.textContent = session.label + " · Connecting…";
    watch(session, 20000);
    const scheme = location.protocol === "https:" ? "wss" : "ws";
    const socket = new WebSocket(`${scheme}://${location.host}/ws/realtime`);
    session.socket = socket;
    socket.addEventListener("open", () => {
      if (session === active) socket.send(JSON.stringify({ device, max_edge: SEND_EDGE }));
    });
    socket.addEventListener("message", event => receive(session, event.data));
    socket.addEventListener("close", () => {
      if (session === active) stop("Camera service disconnected. Try starting again.");
    });
  }

  function fallback(session, error) {
    if (active !== session) return;
    if (session.device !== "auto") return stop(error.message + " No frames uploaded.");
    session.render = null;
    session.inFlight = false;
    session.lastFrameAt = session.lastReport = 0;
    rate.textContent = "";
    try {
      connect(session, true);
    } catch {
      stop("Could not connect to the camera service.");
    }
  }

  async function start(file) {
    if (active || !panel.open) return;
    const session = {
      controller: new AbortController(),
      options: BGR.options(),
      device: $("device").value,
      video: document.createElement("video"),
      frame: document.createElement("canvas"),
      sample: document.createElement("canvas"),
      inFlight: false,
    };
    active = session;
    clearPreview();
    startButton.disabled = previewButton.disabled = $("webcam-demo").disabled = true;
    stopButton.disabled = false;
    status.textContent = file ? "Opening video…" : "Waiting for camera access…";

    try {
      const { video, options } = session;
      if (options.mode === "blur" && !("filter" in output.getContext("2d"))) {
        return stop("Blur is unavailable in this browser. Choose a different background.");
      }
      if (options.mode === "image") {
        if (!options.backgroundFile) return stop("Choose a background image on the main screen first.");
        const image = await BrowserGPU.still(options.backgroundFile, options.limits);
        if (active !== session) return image.close();
        options.background = image;
      }
      video.muted = true;
      video.playsInline = true;
      if (file) {
        if (file.size > options.limits.max_video_mb * 1048576) return stop("Choose a smaller video.");
        session.url = URL.createObjectURL(file);
        video.loop = true;
        video.src = session.url;
      } else {
        const stream = await navigator.mediaDevices.getUserMedia({ video: { width: 1280 }, audio: false });
        if (session !== active) {
          stream.getTracks().forEach(track => track.stop());
          return;
        }
        session.stream = stream;
        stream.getVideoTracks()[0].addEventListener("ended", () => {
          if (session === active) stop("Camera disconnected.");
        });
        video.srcObject = stream;
      }
      watch(session, 20000);
      await video.play();
      if (session !== active) return;
      if (!BGR.useBrowser()) return connect(session);
      session.label = "Browser GPU · WebGL";
      status.textContent = session.label + " · Warming up MODNet…";
      watch(session, 100000);
      try {
        session.render = await BrowserGPU.renderer(options, "webcam", 320, session.controller.signal, output);
        await sendFrame(session);
      } catch (error) {
        fallback(session, error);
      }
    } catch (error) {
      if (session !== active) return;
      if (session.options.mode === "image" && !session.options.background) return stop(error.message);
      if (file) return stop("Could not play this video. Try another clip.");
      stop(error.name === "NotAllowedError"
        ? "Allow camera access in your browser to start the preview."
        : "Could not start the camera. Check that it’s connected and available.");
    }
  }

  function save() {
    output.toBlob((blob) => {
      if (!blob) {
        status.textContent = "Could not save this frame. Try again.";
        return;
      }
      const link = document.createElement("a");
      link.href = URL.createObjectURL(blob);
      link.download = `portrait-${Date.now()}.png`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 10000);
    }, "image/png");
  }

  reset();
  launcher.addEventListener("click", () => {
    reset();
    const background = BGR.options().mode;
    $("webcam-info").textContent = background[0].toUpperCase() + background.slice(1) +
      " · " + $("device-hint").textContent;
    if (!hasCamera) status.textContent = "Camera access needs a supported browser on localhost or HTTPS.";
    panel.showModal();
  });
  $("webcam-close").addEventListener("click", () => panel.close());
  startButton.addEventListener("click", () => start());
  previewButton.addEventListener("click", () => fileInput.click());
  $("webcam-demo").addEventListener("click", async () => {
    try {
      await start(await Studio.sampleFile("coast.mp4"));
    } catch {
      status.textContent = "Could not open the sample video.";
    }
  });
  fileInput.addEventListener("change", () => {
    const file = fileInput.files[0];
    fileInput.value = "";
    if (file) start(file);
  });
  stopButton.addEventListener("click", () => stop("Preview stopped."));
  saveButton.addEventListener("click", save);
  panel.addEventListener("close", () => {
    if (!panel.open) reset();
  });
  window.addEventListener("pagehide", reset);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden && active) stop("Camera stopped while this tab was hidden.");
  });
})();
