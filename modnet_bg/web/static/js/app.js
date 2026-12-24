/* A local queue keeps the original files in the browser. Two uploads can run
   at a time. Every row keeps its identity when another item finishes or fails. */
(() => {
  "use strict";

  const $ = id => document.getElementById(id);
  const devices = { cpu: "CPU", mps: "Apple GPU", cuda: "NVIDIA GPU" };
  const state = { files: [], selected: null, busy: false, archiving: false, revision: 0, autoGPU: false };
  const terminal = ["done", "cancelled", "error"];
  const labels = { transparent: "Removed", image: "Replaced", blur: "Blurred", color: "Color", matte: "Matte" };
  const mode = () => $("mode").querySelector(":checked").value;
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const title = document.title;
  const viewPicker = document.querySelector(".view-picker");
  let noticeTimer;

  function element(tag, className, text) {
    const node = document.createElement(tag);
    node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  function setStatus(text, tone = "") {
    clearTimeout(noticeTimer);
    $("status-region").dataset.tone = tone;
    $("status-region").textContent = text;
    noticeTimer = setTimeout(() => { $("status-region").textContent = ""; }, 6000);
  }

  async function toggleNotifications() {
    const button = $("notify");
    const enable = button.getAttribute("aria-checked") !== "true";
    if (enable) {
      try {
        if (!window.Notification || await Notification.requestPermission() !== "granted") {
          throw new Error();
        }
      } catch {
        setStatus("Browser notifications unavailable. Completion will appear in this tab.");
        return;
      }
    }
    button.setAttribute("aria-checked", String(enable));
    setStatus(enable ? "Browser notifications on for this tab." : "Browser notifications off.");
  }

  function finished(batch) {
    const count = status => batch.filter(row => row.outcome === status).length;
    const summary = [count("done") + " ready", count("error") && count("error") + " failed",
      count("cancelled") && count("cancelled") + " cancelled"].filter(Boolean).join(" · ");
    const message = "Batch complete · " + summary;
    setStatus(message, count("error") ? "error" : "");
    if (document.hidden) document.title = message;
    if ($("notify").getAttribute("aria-checked") === "true") {
      try {
        const note = new Notification("MODNet", { body: message, tag: "modnet-batch" });
        note.onclick = () => { window.focus(); note.close(); };
      } catch {
        $("notify").setAttribute("aria-checked", "false");
      }
    }
  }

  async function api(path, options = {}) {
    const response = await fetch("/api/" + path, options);
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      throw new Error(body.error || "Request failed (" + response.status + "). Try again.");
    }
    return response;
  }

  async function loadCapabilities() {
    const info = await (await api("capabilities")).json();
    state.server = devices[info.default_device];
    state.autoGPU = BrowserGPU.supported && info.configured_device === "auto";
    $("device").options[0].text = "Auto · " + (state.autoGPU ? "WebGL" : state.server);
    if (BrowserGPU.supported) $("device").add(new Option("Browser GPU · WebGL", "webgl"));
    for (const device of info.devices) $("device").add(new Option("Server · " + devices[device], device));
    state.limits = info.limits;
    deviceHint();
    renderQueue();
  }

  function useBrowser() {
    return $("device").value === "webgl" || ($("device").value === "auto" && state.autoGPU);
  }

  function deviceHint() {
    if (!state.limits) return;
    $("device-hint").textContent = $("device").value === "webgl" ?
      "Media stays in this browser. No server fallback." :
      useBrowser() ? "WebGL first, then server " + state.server + " if needed." :
      "Files and live frames are processed on the server.";
  }

  function options() {
    return {
      mode: mode(), color: $("color").value, blur: $("blur-radius").value,
      limits: state.limits, backgroundFile: $("background-input").files[0],
    };
  }

  function videoFile(file) {
    return file.type.startsWith("video/") || /\.(mov|mp4|avi|webm)$/i.test(file.name);
  }

  function thumbnailFor(row) {
    const thumb = element("span", "thumb");
    if (videoFile(row.file) && row.sample !== "coast.mp4") {
      thumb.textContent = "VIDEO";
    } else {
      const img = new Image();
      img.alt = "";
      img.loading = "lazy";
      img.src = row.sample === "coast.mp4" ? "/static/examples/coast.jpg" : row.url;
      img.onerror = () => { thumb.textContent = "FILE"; };
      thumb.append(img);
    }
    return thumb;
  }

  function downloadLink(link, job) {
    link.href = job.url || "/api/jobs/" + job.id + "/result";
    link.download = job.result_name;
  }

  function switchView(view) {
    $("viewer").dataset.view = view;
    BGRCompare.playback($("viewer"), view);
    for (const choice of viewPicker.children) {
      choice.setAttribute("aria-pressed", String(choice.dataset.view === view));
    }
  }

  function showPreview(row) {
    if (state.selected) {
      state.selected.item.classList.remove("selected");
      state.selected.item.querySelector(".select-file").removeAttribute("aria-current");
    }
    state.selected = row;
    if (row) {
      row.item.classList.add("selected");
      row.item.querySelector(".select-file").setAttribute("aria-current", "true");
    }
    const done = row?.job.status === "done";
    const viewer = $("viewer");
    const save = $("save");
    for (const video of viewer.querySelectorAll("video")) video.pause();
    viewer.replaceChildren();
    for (const choice of viewPicker.children) choice.disabled = false;
    save.hidden = !done;
    const sample = !row || (row.sample && !done && !videoFile(row.file));
    viewPicker.hidden = !sample && !done;
    switchView("compare");
    if (done || sample) {
      const wrapper = element("div", "");
      if (sample) {
        const name = row?.sample === "sunny.jpg" ? "sunny" : "portrait";
        wrapper.dataset.sample = "";
        wrapper.dataset.before = "/static/examples/" + name + ".jpg";
        wrapper.dataset.after = "/static/examples/" + name + ".webp";
        wrapper.dataset.kind = "image";
      } else {
        downloadLink(save, row.job);
        save.querySelector("span").textContent = "Download " + row.job.result_name.split(".").pop().toUpperCase();
        wrapper.dataset.before = row.url;
        wrapper.dataset.after = save.href;
        wrapper.dataset.kind = row.job.kind;
        wrapper.dataset.originalKind = videoFile(row.file) ? "video" : "image";
        wrapper.dataset.label = labels[row.output];
      }
      viewer.append(wrapper);
      document.dispatchEvent(new CustomEvent("bgr:preview", { detail: { wrapper } }));
      for (const media of wrapper.querySelectorAll("img, video")) {
        media.addEventListener("error", () => {
          if (wrapper.parentNode !== viewer) return;
          const original = !!media.closest(".compare__layer--before");
          const unavailable = original ? "original" : "result";
          const available = original ? "result" : "original";
          viewPicker.querySelector('[data-view="compare"]').disabled = true;
          viewPicker.querySelector('[data-view="' + unavailable + '"]').disabled = true;
          if (viewPicker.querySelector('[data-view="' + available + '"]').disabled) {
            viewer.replaceChildren(element("p", "no-preview", "Preview unavailable. Download to view."));
            viewPicker.hidden = true;
          } else {
            switchView(available);
          }
        }, { once: true });
      }
    } else {
      const media = document.createElement(videoFile(row.file) ? "video" : "img");
      media.alt = "Selected original";
      media.controls = true;
      media.playsInline = true;
      media.src = row.url;
      media.onerror = () => {
        media.replaceWith(element("p", "no-preview", "No preview available for this file."));
      };
      viewer.append(media);
    }
    Studio.attach(row?.file.name || "Sample photo", row && videoFile(row.file), sample, row?.sample);
  }

  function action(parent, text, fn, label) {
    const button = element("button", label ? "plain" : "button", text);
    if (label) button.setAttribute("aria-label", label);
    button.onclick = fn;
    parent.append(button);
    return button;
  }

  function makeRow(file, sample) {
    const item = element("li", "queue-item");
    const row = { file, sample, url: URL.createObjectURL(file), job: { status: "ready" }, item };
    const selector = element("button", "select-file");
    selector.onclick = () => {
      showPreview(row);
      if (matchMedia("(max-width: 799px)").matches) {
        document.querySelector(".preview").scrollIntoView({ block: "nearest" });
      }
    };
    const details = element("span", "details");
    row.meta = element("span", "meta");
    row.progress = element("span", "bar-row");
    const track = element("span", "bar");
    track.setAttribute("role", "progressbar");
    track.setAttribute("aria-label", file.name);
    track.append(element("span", "bar__fill"));
    row.progress.append(track, element("span", "bar__pct"));
    details.append(element("span", "name", file.name), row.meta, row.progress);
    selector.append(thumbnailFor(row), details);
    row.actions = element("div", "actions");
    item.append(selector, row.actions);
    $("queue").append(item);
    updateRow(row);
    return row;
  }

  function updateRow(row) {
    const { job, file, progress, actions, item } = row;
    const active = ["waiting", "uploading", "queued", "running"].includes(job.status);
    const pct = Math.round(job.progress * 100) || 0;
    const descriptions = {
      ready: "Ready · " + (file.size / 1048576).toFixed(1) + " MB",
      waiting: "Waiting", uploading: "Uploading…", queued: "Queued", cancelled: "Cancelled",
      expired: "Expired · Process again to download", error: job.error,
      done: row.warning || (job.url ? "Done · Browser GPU (WebGL)" :
        "Done · Server " + devices[job.device_used || "cpu"] + (row.fallback ? " · Fallback" : "")),
    };
    row.meta.textContent = row.cancelling ? "Cancelling…" : descriptions[job.status] || job.stage || "Processing…";
    progress.hidden = !active;
    progress.firstChild.setAttribute("aria-valuenow", pct);
    progress.firstChild.firstChild.style.width = pct + "%";
    progress.lastChild.textContent = pct + "%";

    if (item.dataset.status === job.status) return;
    item.dataset.status = job.status;
    actions.replaceChildren();
    if (active) {
      const cancel = action(actions, "Cancel", () => cancelJob(row));
      cancel.classList.add("cancel");
      cancel.disabled = !!row.cancelling;
    } else {
      if (job.status === "done") {
        const link = element("a", "button icon-btn");
        link.setAttribute("aria-label", "Download " + file.name);
        link.title = "Download " + file.name;
        link.append($("save").querySelector("svg").cloneNode(true));
        downloadLink(link, job);
        actions.append(link);
      } else if (job.status !== "ready") {
        action(actions, "Retry", () => submit([row]));
      }
      action(actions, "×", () => removeFile(row), "Remove " + file.name);
    }
  }

  function needsProcessing(row) {
    return row.job.status !== "done" || row.revision !== state.revision;
  }

  function renderQueue() {
    const locked = state.busy || state.archiving;
    const total = state.files.length;
    const done = state.files.filter(row => row.job.status === "done").length;
    const pending = state.files.filter(needsProcessing).length;
    $("batch").hidden = !total;
    $("counts").textContent = done + " of " + total + " complete";
    $("video-format").hidden = !state.files.some(row => videoFile(row.file));
    $("video-format").textContent = mode() === "transparent"
      ? "Transparent videos download as silent WebM. Choose another background for MP4 with audio."
      : "Videos download as MP4 with audio when available.";
    $("download-all").hidden = done < 2;
    $("download-all").disabled = state.archiving;
    $("start").hidden = !total || (!pending && !state.busy);
    $("start").disabled = locked || !state.limits;
    $("start").firstChild.textContent = state.busy ? "Processing…" :
      pending === 1 ? "Remove background" : "Process " + pending + " files";
    document.querySelector(".workspace").classList.toggle("queued", total > 0);
    document.querySelector(".workspace").classList.toggle("multiple", total > 1);
    $("settings").disabled = $("device").disabled = $("clear").disabled = locked;
    $("camera").disabled = state.busy || !state.limits;
    for (const btn of document.querySelectorAll(".actions button:not(.cancel)")) btn.disabled = locked;
  }

  function addFiles(files, sample = null) {
    const added = [];
    const maxBytes = state.limits && Math.max(state.limits.max_image_mb, state.limits.max_video_mb) * 1048576;
    for (const file of files) {
      if (!file.size || (maxBytes && file.size > maxBytes)) {
        setStatus("Skipped an empty file or a file over the upload limit.", "error");
        continue;
      }
      if (state.files.length >= 100) {
        setStatus("The queue holds 100 files. Clear completed files to add more.", "error");
        break;
      }
      const row = makeRow(file, sample);
      state.files.push(row);
      added.push(row);
    }
    if (added.length && !state.busy) showPreview(added[0]);
    if (added.length && state.busy) setStatus("Files added. Start the next batch when this one finishes.");
    renderQueue();
  }

  function discard(job) {
    if (job?.url) URL.revokeObjectURL(job.url);
    if (job?.id) api("jobs/" + job.id + "?discard=1", { method: "DELETE" }).catch(() => {});
  }

  function expireResults() {
    if (state.archiving) return;
    let changed = false;
    for (const row of state.files) {
      if (row.job.status !== "done" || row.job.expiresAt > Date.now()) continue;
      if (row.job.url) URL.revokeObjectURL(row.job.url);
      row.job = { status: "expired" };
      updateRow(row);
      if (state.selected === row) showPreview(row);
      changed = true;
    }
    if (changed) renderQueue();
  }

  function removeFile(row) {
    if (state.busy || state.archiving) return;
    state.files.splice(state.files.indexOf(row), 1);
    discard(row.job);
    row.item.remove();
    if (state.selected === row) showPreview(state.files[0] || null);
    URL.revokeObjectURL(row.url);
    renderQueue();
  }

  async function cancelJob(row) {
    if (row.job.status === "waiting") {
      row.job = { status: "cancelled" };
    } else {
      row.cancelling = true;
      row.controller?.abort();
      row.actions.firstChild.disabled = true;
      if (row.job.id) {
        try {
          await api("jobs/" + row.job.id, { method: "DELETE" });
        } catch {
          row.cancelling = false;
          row.actions.firstChild.disabled = false;
          setStatus("Could not cancel the file. Check the connection.", "error");
        }
      }
    }
    updateRow(row);
    renderQueue();
  }

  async function poll(row) {
    let failures = 0;
    while (!terminal.includes(row.job.status)) {
      await wait(450);
      try {
        row.job = await (await api("jobs/" + row.job.id)).json();
        failures = 0;
      } catch (error) {
        if (++failures >= 3) throw error;
        await wait(750);
      }
      updateRow(row);
    }
  }

  function finishRow(row) {
    const previous = row.previous;
    row.outcome = row.job.status;
    if (row.outcome === "done") {
      row.job.expiresAt = Date.now() + row.job.expires_in * 1000;
      discard(previous?.job);
    } else if (previous && previous.job.expiresAt > Date.now()) {
      // Keep the last good download available when a replacement fails.
      discard(row.job);
      row.warning = (row.job.error || "Cancelled.") + " Previous result kept.";
      Object.assign(row, previous);
    } else if (previous) {
      discard(previous.job);
    }
    row.previous = null;
    row.cancelling = false;
    updateRow(row);
    renderQueue();
    if (row === state.selected) showPreview(row);
  }

  async function processRow(row) {
    try {
      if (useBrowser()) {
        row.controller = new AbortController();
        const { signal } = row.controller;
        const progress = (stage, fraction) => {
          row.job = { status: "running", stage, progress: fraction };
          updateRow(row);
        };
        progress("Opening in browser…", 0);
        try {
          row.job = await BrowserGPU.process(row.file, videoFile(row.file), options(), signal, progress);
          return;
        } catch (error) {
          if (signal.aborted) {
            row.job = { status: "cancelled" };
            return;
          }
          if ($("device").value === "webgl") {
            throw new Error(error.message + " No media uploaded. Try a server device.");
          }
          row.fallback = true;
          setStatus("WebGL could not process this file. Using the server " + state.server + ".");
        } finally {
          row.controller = null;
        }
      }
      row.job = { status: "uploading" };
      updateRow(row);
      const form = new FormData();
      form.append("file", row.file);
      form.append("mode", row.output);
      form.append("device", $("device").value);
      form.append("color", $("color").value);
      form.append("blur_radius", $("blur-radius").value);
      if (row.output === "image") form.append("background", $("background-input").files[0]);
      row.job = await (await api("jobs", { method: "POST", body: form })).json();
      if (row.cancelling && !terminal.includes(row.job.status)) await cancelJob(row);
      updateRow(row);
      await poll(row);
    } catch (error) {
      row.job = { id: row.job.id, status: "error", error: error.message };
    } finally {
      finishRow(row);
    }
  }

  async function submit(batch = state.files.filter(needsProcessing)) {
    if (state.busy || state.archiving || !state.limits || !batch.length) return;
    if (mode() === "image" && !$("background-input").files.length) {
      setStatus("Choose a background image first.", "error");
      $("background-input").focus();
      return;
    }
    state.busy = true;
    setStatus("");
    for (const row of batch) {
      row.warning = "";
      row.previous = row.job.status === "done" ?
        { job: row.job, revision: row.revision, output: row.output } : null;
      row.fallback = false;
      if (!row.previous) discard(row.job);
      row.job = { status: "waiting" };
      row.output = mode();
      row.revision = state.revision;
      updateRow(row);
    }
    showPreview(batch[0]);
    renderQueue();
    const tasks = batch.values();
    async function worker() {
      for (const row of tasks) {
        if (row.job.status === "waiting") await processRow(row);
        else finishRow(row);
      }
    }
    if (useBrowser()) await worker();
    else await Promise.all([worker(), worker()]);
    state.busy = false;
    renderQueue();
    const firstReady = batch.find(row => row.job.status === "done");
    if (firstReady && state.selected?.job.status !== "done") showPreview(firstReady);
    finished(batch);
  }

  async function downloadAll() {
    if (state.archiving) return;
    expireResults();
    const jobs = state.files.filter(row => row.job.status === "done").map(row => row.job);
    if (!jobs.length) return;
    state.archiving = true;
    renderQueue();
    try {
      let zip;
      if (jobs.some(job => job.url)) {
        const { downloadZip } = await import("./local-zip.js");
        zip = await downloadZip(jobs);
      } else {
        const response = await api("jobs/zip", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ids: jobs.map(job => job.id) }),
        });
        zip = await response.blob();
      }
      const link = document.createElement("a");
      link.href = URL.createObjectURL(zip);
      link.download = "backgrounds.zip";
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 30000);
    } catch (error) {
      setStatus(error.message, "error");
    } finally {
      state.archiving = false;
      expireResults();
      renderQueue();
    }
  }

  const zone = $("drop-zone");
  zone.onclick = $("add-more").onclick = () => $("file-input").click();
  for (const choice of viewPicker.children) choice.onclick = () => switchView(choice.dataset.view);
  $("file-input").onchange = event => {
    addFiles(event.target.files);
    event.target.value = "";
  };
  document.addEventListener("dragover", event => {
    if (event.dataTransfer.types.includes("Files")) {
      event.preventDefault();
      zone.classList.add("is-dragging");
    }
  });
  document.addEventListener("dragleave", event => {
    if (!event.relatedTarget) zone.classList.remove("is-dragging");
  });
  document.addEventListener("drop", event => {
    zone.classList.remove("is-dragging");
    if (!event.dataTransfer.files.length || event.target === $("background-input")) return;
    event.preventDefault();
    addFiles(event.dataTransfer.files);
  });

  for (const button of document.querySelectorAll("button[data-sample]")) {
    button.onclick = async () => {
      const name = button.dataset.sample;
      try {
        addFiles([await Studio.sampleFile(name)], name);
      } catch {
        setStatus("Could not open the sample.", "error");
      }
    };
  }
  function syncOptions() {
    for (const row of document.querySelectorAll("[data-when-mode]")) {
      row.hidden = row.dataset.whenMode !== mode();
    }
    Studio.swatches();
    deviceHint();
    state.revision++;
    renderQueue();
  }
  $("device").onchange = $("settings").onchange = syncOptions;
  $("notify").onclick = toggleNotifications;
  $("clear").onclick = () => {
    for (const row of [...state.files]) removeFile(row);
    setStatus("Queue cleared.");
  };
  $("start").onclick = () => submit();
  $("download-all").onclick = downloadAll;
  setInterval(expireResults, 1000);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
      document.title = title;
      expireResults();
    }
  });
  window.BGR = { state, addFiles, submit, poll, renderQueue, removeFile, options, useBrowser, devices, setStatus };
  showPreview(null);
  syncOptions();
  loadCapabilities().catch(() => {
    $("device-hint").textContent = "Server unavailable. Reload this page to reconnect.";
  });
})();
