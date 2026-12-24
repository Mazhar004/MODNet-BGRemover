// Rebuild the same-origin browser runtime with npm ci --ignore-scripts && npm run build.
// Committed outputs let the Docker and Python installs work without Node or a CDN.
import { build } from "esbuild";
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
const out = "modnet_bg/web/static/vendor/";
const modules = {
  gpu: `import "@tensorflow/tfjs-backend-webgl";
    export { env, setBackend, getBackend, backend, ready, tidy, tensor, tensor3d,
      reshape, dispose, cast, sub, mul, add, split, relu, relu6, moments, rsqrt,
      mean, matMul, concat, sigmoid, image, conv2d, depthwiseConv2d, fused,
      browser, slice, memory } from "@tensorflow/tfjs-core";`,
  media: `globalThis[Symbol.for("mediabunny:workerUrl")] = new URL("./media-worker.js", import.meta.url);
    export { BlobSource, Conversion, Input, MATROSKA, MP4, Mp4OutputFormat,
      Output, QTFF, StreamTarget, WEBM, WebMOutputFormat } from "mediabunny";`,
  zip: 'export { Zip, ZipPassThrough } from "fflate";',
};
for (const [name, contents] of Object.entries(modules)) {
  await build({
    stdin: { contents, resolveDir: process.cwd() },
    outfile: out + name + ".js", bundle: true, minify: true,
    platform: "browser", format: "esm", target: "es2022",
    // long.js has an optional Wasm fast path. Do not relax the app CSP.
    define: name === "gpu" ? { WebAssembly: "undefined" } : {},
    banner: { js: "/*! Generated with scripts/browser-assets.mjs. See LICENSES.txt. */" },
  });
}
copyFileSync("node_modules/mediabunny/dist/bundles/mediabunny.worker.js", out + "media-worker.js");
const read = file => readFileSync("node_modules/" + file, "utf8").replaceAll("\r", "");
const version = name => JSON.parse(read(name + "/package.json")).version;
const media = version("mediabunny");
const notices = [
  "Third-party browser code, bundled and minified using esbuild.",
  "TensorFlow.js core, CPU helpers and WebGL backend " + version("@tensorflow/tfjs-core") +
    " (Google LLC) and long " + version("long") + " (Daniel Wirtz)",
  read("long/LICENSE"),
  "Mediabunny " + media + " (Vanilagy). Unmodified upstream source is available at",
  "https://registry.npmjs.org/mediabunny/-/mediabunny-" + media + ".tgz",
  "https://github.com/Vanilagy/mediabunny/tree/4a470008c6ec73c0ae614d7446e84374f78770ac",
  read("mediabunny/LICENSE"),
  "fflate " + version("fflate"), read("fflate/LICENSE"),
  "seedrandom " + version("seedrandom"), read("seedrandom/seedrandom.js").split("*/")[0].slice(2),
  read("seedrandom/lib/alea.js").split("(function")[0],
];
writeFileSync(out + "LICENSES.txt", notices.join("\n\n").replace(/[ \t]+$/gm, "").trim() + "\n");
