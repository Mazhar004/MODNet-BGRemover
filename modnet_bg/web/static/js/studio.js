// The canvas keeps its native aspect ratio. Zoom changes both layers together,
// so dragging the reveal handle never shifts one image relative to the other.
(() => {
  "use strict";
  const $ = id => document.getElementById(id);
  const stage = document.querySelector(".stage");
  const canvas = document.querySelector(".canvas");
  const viewer = $("viewer");
  const enlarged = $("enlarged");
  let width, height, zoom;
  let demo, backgroundUrl;
  const presets = [...document.querySelectorAll(".preset")];

  // A null zoom follows the available space. A numeric zoom uses source pixels.
  const fitScale = () => Math.min(canvas.clientWidth / width, canvas.clientHeight / height);

  function resize(next = zoom) {
    if (!width || !height || !canvas.clientWidth || !canvas.clientHeight) return;
    // Remember the current focus point while zooming or resizing the window.
    const center = (offset, area, content) => (offset + area / 2) / Math.max(area, content);
    const x = center(canvas.scrollLeft, canvas.clientWidth, viewer.offsetWidth);
    const y = center(canvas.scrollTop, canvas.clientHeight, viewer.offsetHeight);
    const fit = fitScale();
    const min = Math.min(fit * 0.5, 1);
    const max = Math.max(fit * 3, 2);
    zoom = next === null ? null : Math.min(max, Math.max(min, next));
    const scale = zoom ?? fit;
    viewer.style.width = Math.max(1, Math.floor(width * scale)) + "px";
    viewer.style.height = Math.max(1, Math.floor(height * scale)) + "px";
    canvas.scrollLeft = viewer.offsetWidth * x - canvas.clientWidth / 2;
    canvas.scrollTop = viewer.offsetHeight * y - canvas.clientHeight / 2;
    $("zoom-reset").textContent = Math.round(scale * 100) + "%";
    $("zoom-out").disabled = scale <= min;
    $("zoom-in").disabled = scale >= max;
  }

  new ResizeObserver(() => resize()).observe(canvas);
  $("zoom-out").onclick = () => resize((zoom ?? fitScale()) / 1.25);
  $("zoom-in").onclick = () => resize((zoom ?? fitScale()) * 1.25);
  $("zoom-reset").onclick = () => resize(1);
  $("fit").onclick = () => resize(null);
  $("expand").onclick = () => {
    enlarged.append(stage);
    enlarged.showModal();
    $("collapse").focus();
  };
  $("collapse").onclick = () => enlarged.close();
  enlarged.onclose = () => {
    document.querySelector(".preview").append(stage);
    $("expand").focus();
  };

  function attach(name, video, sample, sampleName) {
    demo = null;
    width = height = 0;
    zoom = null;
    $("mode").classList.toggle("sunny", sampleName === "sunny.jpg");
    viewer.style.removeProperty("width");
    viewer.style.removeProperty("height");
    $("preview-note").textContent = name;
    $("preview-note").title = name;
    document.querySelector(".file-title use").setAttribute("href", video ? "#i-video" : "#i-image");
    $("dimensions").textContent = "";
    document.querySelector(".zoom").hidden = true;
    const media = viewer.querySelector(".compare__layer--after > *") || viewer.firstElementChild;
    if (!media) return;
    function loaded() {
      if (!viewer.contains(media)) return;
      width = media.videoWidth || media.naturalWidth;
      height = media.videoHeight || media.naturalHeight;
      if (!width || !height) return;
      $("dimensions").textContent = width + " × " + height + " px";
      document.querySelector(".zoom").hidden = false;
      resize(null);
      if (sample) {
        const layer = media.parentElement;
        const source = new Image();
        source.src = viewer.querySelector(".compare__layer--before img").src;
        demo = { layer, mask: media, source, result: document.createElement("canvas") };
        source.decode().then(refreshDemo).catch(() => {});
      }
    }
    if (media.videoWidth || media.naturalWidth) loaded();
    else media.addEventListener(media.tagName === "VIDEO" ? "loadedmetadata" : "load", loaded, { once: true });
  }

  // Reuse real MODNet transparency for immediate sample previews. Real jobs
  // and downloads still run through the selected inference device.
  function refreshDemo() {
    if (!demo || !demo.source.naturalWidth) return;
    const { mask, source, result, layer } = demo;
    const options = BGR.options();
    const replacement = options.mode === "image";
    const preview = options.mode !== "transparent" && (!replacement || background?.naturalWidth);
    const label = { color: "Color", image: "Replaced", matte: "Matte", blur: "Blurred" };
    if (preview) {
      options.background = background;
      try {
        BrowserGPU.compose(result, source, mask, options);
      } catch {
        layer.replaceChildren(mask);
        return;
      }
    }
    layer.replaceChildren(preview ? result : mask);
    layer.parentNode.querySelector(".compare__tag--after").textContent = preview ? label[options.mode] : "Removed";
  }

  let background = null;
  function updateBackground() {
    if (backgroundUrl) URL.revokeObjectURL(backgroundUrl);
    const file = $("background-input").files[0];
    $("background-name").textContent = file?.name || "Choose a background image";
    background = null;
    if (!file) return;
    backgroundUrl = URL.createObjectURL(file);
    background = new Image();
    background.src = backgroundUrl;
    background.decode().then(refreshDemo).catch(() => {});
  }
  $("background-input").addEventListener("change", updateBackground);

  function swatches() {
    const hex = $("color").value;
    const active = document.querySelector("#mode :checked").value === "color";
    $("hex").value = hex.toUpperCase();
    document.querySelector(".swatch.color").style.backgroundColor = hex;
    for (const preset of presets) {
      preset.setAttribute("aria-pressed", String(active && preset.dataset.color === hex));
    }
    $("blur-value").value = $("blur-radius").value + " px";
    refreshDemo();
  }

  const colorRadio = document.querySelector('[name="mode"][value="color"]');
  for (const preset of presets) {
    preset.style.backgroundColor = preset.dataset.color;
    preset.onclick = () => {
      $("color").value = preset.dataset.color;
      colorRadio.checked = true;
      $("color").dispatchEvent(new Event("change", { bubbles: true }));
    };
  }
  $("color").onchange = () => { colorRadio.checked = true; };
  $("hex").onchange = event => {
    const hex = event.target.value.trim().replace(/^#/, "");
    if (/^[0-9a-f]{6}$/i.test(hex)) $("color").value = "#" + hex;
    else {
      event.stopPropagation();
      swatches();
      BGR.setStatus("Use six hexadecimal digits, for example #FF8167.", "error");
    }
  };
  $("hex").onkeydown = event => { if (event.key === "Enter") event.target.blur(); };
  $("blur-radius").oninput = swatches;

  async function sampleFile(name) {
    const response = await fetch("/static/examples/" + name);
    if (!response.ok) throw new Error("Sample unavailable");
    const media = await response.blob();
    return new File([media], name, { type: media.type });
  }
  window.Studio = { attach, swatches, sampleFile };
})();
