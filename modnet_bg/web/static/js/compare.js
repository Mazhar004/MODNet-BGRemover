/* Draggable before/after divider over a result.
   Listens for app.js's bgr:preview event and upgrades the node in place. */
(() => {
  "use strict";

  function mediaElement(source, kind) {
    if (kind === "video") {
      const video = document.createElement("video");
      video.src = source;
      video.controls = false;
      video.muted = true;
      video.loop = true;
      video.playsInline = true;
      video.play().catch(() => {});
      return video;
    }
    const image = document.createElement("img");
    image.src = source;
    image.alt = "";
    return image;
  }

  // Only the visible video should play sound or respond to seeking. Compare
  // uses two synchronized, muted layers so the divider remains draggable.
  function playback(viewer, view) {
    const original = viewer.querySelector(".compare__layer--before video");
    const result = viewer.querySelector(".compare__layer--after video");
    const current = original?.controls ? original : result;
    const position = current?.currentTime || 0;
    for (const video of [original, result]) {
      if (!video) continue;
      video.controls = view === (video === original ? "original" : "result");
      video.muted = true;
      if (video.controls || view === "compare") {
        if (video !== current && video.readyState) video.currentTime = position;
        video.play().catch(() => {});
      } else {
        video.pause();
      }
    }
  }

  function mount(wrapper) {
    const { before, after, kind } = wrapper.dataset;
    if (!before || !after) return;

    wrapper.classList.add("compare", "checker");
    wrapper.innerHTML = "";

    const afterLayer = document.createElement("div");
    afterLayer.className = "compare__layer compare__layer--after";
    const afterMedia = mediaElement(after, kind);
    afterLayer.append(afterMedia);

    const beforeLayer = document.createElement("div");
    beforeLayer.className = "compare__layer compare__layer--before";
    const original = mediaElement(before, wrapper.dataset.originalKind || kind);
    beforeLayer.append(original);
    if (original.tagName === "VIDEO" && afterMedia.tagName === "VIDEO") {
      afterMedia.addEventListener("timeupdate", () => {
        if (original.controls || afterMedia.controls) return;
        if (Math.abs(original.currentTime - afterMedia.currentTime) > 0.15) {
          original.currentTime = afterMedia.currentTime;
        }
      });
    }

    // Corner tags: the split is meaningless without naming the two sides.
    const beforeTag = document.createElement("span");
    beforeTag.className = "compare__tag compare__tag--before";
    beforeTag.textContent = "Original";
    const afterTag = document.createElement("span");
    afterTag.className = "compare__tag compare__tag--after";
    afterTag.textContent = wrapper.dataset.label || "Removed";

    const handle = document.createElement("button");
    handle.type = "button";
    handle.className = "compare__handle";
    handle.setAttribute("role", "slider");
    handle.setAttribute("aria-label", kind === "video" ? "Reveal the original video" : "Reveal the original image");
    handle.setAttribute("aria-valuemin", "0");
    handle.setAttribute("aria-valuemax", "100");

    // Chevrons inside the puck, so it reads as draggable rather than decorative.
    const grip = document.createElement("span");
    grip.className = "compare__grip";
    grip.setAttribute("aria-hidden", "true");
    grip.innerHTML =
      '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" ' +
      'stroke="currentColor" stroke-width="2.5" stroke-linecap="round" ' +
      'stroke-linejoin="round"><path d="m15 18-6-6 6-6"/></svg>' +
      '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" ' +
      'stroke="currentColor" stroke-width="2.5" stroke-linecap="round" ' +
      'stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>';
    handle.append(grip);

    let position = 50;

    function apply(next) {
      position = Math.min(100, Math.max(0, next));
      beforeLayer.style.clipPath = `inset(0 ${100 - position}% 0 0)`;
      wrapper.style.setProperty("--split", position + "%");
      handle.setAttribute("aria-valuenow", String(Math.round(position)));
    }

    function fromPointer(event) {
      const box = wrapper.getBoundingClientRect();
      apply(((event.clientX - box.left) / box.width) * 100);
    }

    let dragging = false;
    wrapper.addEventListener("pointerdown", (event) => {
      if (event.target.controls) return;
      dragging = true;
      wrapper.setPointerCapture(event.pointerId);
      fromPointer(event);
    });
    wrapper.addEventListener("pointermove", (event) => dragging && fromPointer(event));
    wrapper.addEventListener("pointerup", () => {
      dragging = false;
    });
    wrapper.addEventListener("pointercancel", () => {
      dragging = false;
    });

    handle.addEventListener("keydown", (event) => {
      const step = event.shiftKey ? 10 : 2;
      if (event.key === "ArrowLeft") {
        apply(position - step);
        event.preventDefault();
      }
      if (event.key === "ArrowRight") {
        apply(position + step);
        event.preventDefault();
      }
      if (event.key === "Home") {
        apply(0);
        event.preventDefault();
      }
      if (event.key === "End") {
        apply(100);
        event.preventDefault();
      }
    });

    wrapper.append(afterLayer, beforeLayer, beforeTag, afterTag, handle);
    apply("sample" in wrapper.dataset ? 60 : 50);
  }

  document.addEventListener("bgr:preview", (event) => mount(event.detail.wrapper));
  window.BGRCompare = { mount, playback };
})();
