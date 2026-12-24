// A dedicated worker owns the WebGL context and the current model. No
// pixels, filenames or derived images are transmitted to the model server.
import * as tf from "../vendor/gpu.js";
import "./modnet.js";

let model;
let current;

async function prepare(key) {
  if (current === key) return;
  if (!await tf.setBackend("webgl") || tf.getBackend() !== "webgl" ||
      tf.env().getNumber("WEBGL_VERSION") !== 2) {
    throw new Error("WebGL 2 is unavailable in this browser.");
  }
  model?.dispose();
  model = null;
  current = null;
  const response = await fetch("/api/models/" + key, { redirect: "error" });
  if (!response.ok) throw new Error("Could not load MODNet from this server.");
  model = globalThis.MODNetModel.load(tf, await response.arrayBuffer());
  current = key;
}

async function predict({ width, height, data }) {
  // The caller resizes just the model input. Keep the original frame for compositing.
  const rgb = new Float32Array(width * height * 3);
  for (let i = 0, j = 0; i < data.length; i += 4) {
    rgb[j++] = data[i] / 127.5 - 1;
    rgb[j++] = data[i + 1] / 127.5 - 1;
    rgb[j++] = data[i + 2] / 127.5 - 1;
  }
  const alpha = tf.tidy(() => model.matte(tf.tensor(rgb, [1, height, width, 3])));
  try {
    const values = await alpha.data();
    if (tf.backend().getGPGPUContext().gl.isContextLost()) {
      throw new Error("Browser GPU disconnected.");
    }
    const mask = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < values.length; i++) {
      if (!Number.isFinite(values[i])) throw new Error("Invalid GPU output.");
      mask[i * 4 + 3] = values[i] * 255;
    }
    return mask;
  } finally {
    alpha.dispose();
  }
}

self.onmessage = async ({ data }) => {
  try {
    if (data.key) {
      await prepare(data.key);
      self.postMessage({ ready: true });
    } else {
      const mask = await predict(data);
      self.postMessage({ mask }, [mask.buffer]);
    }
  } catch (error) {
    console.warn("MODNet WebGL", error);
    self.postMessage({ error: "Could not run MODNet on the browser GPU." });
  }
};
