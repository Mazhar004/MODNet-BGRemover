import { Zip, ZipPassThrough } from "../vendor/zip.js";

const MAX_BYTES = 512 * 1024 ** 2;

function entryName(raw, index) {
  const name = String(raw ?? "").normalize("NFKC").split(/[\\/]/).pop();
  const extension = name.match(/\.(png|webp|jpe?g|mp4|webm)$/i)?.[0] || "";
  const stem = name.slice(0, name.length - extension.length)
    .replace(/[^\p{L}\p{M}\p{N} _-]+/gu, "_").trim();
  // Match the server's numbered archive entries, even for identical filenames.
  const prefix = String(index + 1).padStart(2, "0");
  return prefix + "-" + (Array.from(stem).slice(0, 60).join("") || "result") + extension;
}

export async function downloadZip(jobs) {
  if (!Array.isArray(jobs) || jobs.length < 1 || jobs.length > 100) {
    throw new Error("Select between 1 and 100 results.");
  }
  const controller = new AbortController();
  const parts = [];
  let size = 0;
  const tooLarge = "ZIP exceeds 512 MiB. Download files individually.";
  // Already-compressed images and videos can pass through without workers.
  // Count the actual bytes, including ZIP headers, even without Content-Length.
  const zip = new Zip((error, chunk) => {
    if (error) throw error;
    size += chunk.byteLength;
    if (size > MAX_BYTES) throw new Error(tooLarge);
    if (chunk.byteLength) parts.push(new Blob([chunk]));
  });

  try {
    for (const [index, job] of jobs.entries()) {
      if (job.url ? !job.url.startsWith("blob:") : !/^[\w-]{1,64}$/.test(job.id ?? "")) {
        throw new Error("Invalid result. Process the file again.");
      }
      const response = await fetch(job.url || "/api/jobs/" + job.id + "/result", {
        signal: controller.signal, redirect: "error",
      });
      if (!response.ok || !response.body) {
        throw new Error("A result is unavailable. Process the file again.");
      }
      if (Number(response.headers.get("Content-Length")) > MAX_BYTES - size) {
        throw new Error(tooLarge);
      }
      const entry = new ZipPassThrough(entryName(job.result_name, index));
      zip.add(entry);
      const reader = response.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          entry.push(value);
        }
        entry.push(new Uint8Array(0), true);
      } finally {
        reader.releaseLock();
      }
    }
    zip.end();
    return new Blob(parts, { type: "application/zip" });
  } catch (error) {
    controller.abort();
    zip.terminate();
    throw error;
  }
}
