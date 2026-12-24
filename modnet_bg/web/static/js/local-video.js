import {
  BlobSource, Conversion, Input, MATROSKA, MP4, Mp4OutputFormat, Output,
  QTFF, StreamTarget, WEBM, WebMOutputFormat,
} from "../vendor/media.js";

const MIB = 1024 * 1024;
const MAX_FPS = 120;

// MP4 and WebM both seek back to update their headers. Keep only one copy
// of each block and reject writes over the budget before growing the file.
function boundedFile(limit) {
  const blocks = [];
  let size = 0;
  const target = new StreamTarget(new WritableStream({
    write({ position, data }) {
      const end = position + data.byteLength;
      if (!Number.isSafeInteger(end) || position < 0 || end > limit) {
        throw new Error("The encoded video exceeds the browser size limit.");
      }
      size = Math.max(size, end);
      for (let offset = 0; offset < data.byteLength;) {
        const index = Math.floor(position / MIB);
        const start = position % MIB;
        const count = Math.min(MIB - start, data.byteLength - offset);
        blocks[index] ??= new Uint8Array(MIB);
        blocks[index].set(data.subarray(offset, offset + count), start);
        position += count;
        offset += count;
      }
    },
  }));

  return {
    target,
    blob(type) {
      if (!size) throw new Error("The browser could not encode this video.");
      if (size % MIB) blocks[blocks.length - 1] = blocks.at(-1).subarray(0, size % MIB);
      return new Blob(blocks, { type });
    },
  };
}

function checkSize(width, height) {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) ||
      width < 1 || height < 1 || Math.max(width, height) > 8192 || width * height > 4096 * 2160) {
    throw new Error("Video dimensions exceed the browser limit.");
  }
}

async function inspect(input, maxSeconds) {
  const video = await input.getPrimaryVideoTrack();
  if (!video) throw new Error("No supported video track found.");
  checkSize(await video.getCodedWidth(), await video.getCodedHeight());
  const width = await video.getDisplayWidth();
  const height = await video.getDisplayHeight();
  checkSize(width, height);

  const audio = await input.getPrimaryAudioTrack();
  const tracks = audio ? [video, audio] : [video];
  const start = Math.max(0, await input.getFirstTimestamp(tracks));
  const duration = await input.computeDuration(tracks) - start;
  if (!Number.isFinite(duration) || duration <= 0 || duration > maxSeconds) {
    throw new Error(`Choose a video up to ${maxSeconds} seconds long.`);
  }
  const maxFrames = Math.ceil(duration * MAX_FPS);
  const stats = await video.computePacketStats(maxFrames + 1);
  if (!stats.packetCount || stats.packetCount > maxFrames ||
      !Number.isFinite(stats.averagePacketRate) || stats.averagePacketRate > MAX_FPS + 1e-6) {
    throw new Error("Choose a video with a frame rate of 120 fps or lower.");
  }
  return { video, audio, width, height, maxFrames };
}

async function checkAudio(blob) {
  const result = new Input({ source: new BlobSource(blob), formats: [MP4] });
  try {
    const audio = await result.getPrimaryAudioTrack();
    if (!audio || await audio.getFirstTimestampOrNull() === null) {
      throw new Error("The browser could not preserve the audio track.");
    }
  } finally {
    result.dispose();
  }
}

export async function processVideo(file, render, { mode, limits, signal, onProgress }) {
  signal?.throwIfAborted();
  if (!globalThis.VideoEncoder || !globalThis.VideoDecoder) {
    throw new Error("This browser does not support local video encoding.");
  }
  const maxBytes = (limits?.max_video_mb ?? 250) * MIB;
  const maxSeconds = limits?.max_video_seconds ?? 120;
  if (!file.size || file.size > maxBytes) throw new Error("Video exceeds the upload limit.");

  // A BlobSource and an explicit container list exclude URL and playlist inputs.
  const input = new Input({ source: new BlobSource(file), formats: [MP4, QTFF, WEBM, MATROSKA] });
  const transparent = mode === "transparent";
  const canvas = document.createElement("canvas");
  let conversion;
  let output;
  const abort = () => {
    if (conversion?.state === "executing") void conversion.cancel().catch(() => {});
    input.dispose();
  };
  signal?.addEventListener("abort", abort, { once: true });

  try {
    const { video, audio, width, height, maxFrames } = await inspect(input, maxSeconds);
    signal?.throwIfAborted();
    const result = boundedFile(Math.min(maxBytes, 256 * MIB));
    output = new Output({
      format: transparent ? new WebMOutputFormat() : new Mp4OutputFormat({ fastStart: false }),
      target: result.target,
    });
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    let frames = 0;

    conversion = await Conversion.init({
      input, output, tracks: "primary", tags: {}, showWarnings: false,
      audio: { discard: transparent },
      video: {
        codec: transparent ? "vp9" : "avc",
        alpha: transparent ? "keep" : "discard",
        allowTransformationMetadata: false,
        // Returning a canvas preserves the incoming timestamp and duration,
        // including variable frame rates. Mediabunny owns the sample lifetime.
        async process(sample) {
          signal?.throwIfAborted();
          checkSize(sample.codedWidth, sample.codedHeight);
          const end = sample.timestamp + sample.duration;
          if (++frames > maxFrames || !Number.isFinite(end) || end > maxSeconds + 1e-6 ||
              sample.displayWidth !== width || sample.displayHeight !== height) {
            throw new Error("Unsupported video timing or change in frame dimensions.");
          }
          context.clearRect(0, 0, width, height);
          sample.draw(context, 0, 0);
          const frame = await render(canvas);
          signal?.throwIfAborted();
          if (frame?.width !== width || frame?.height !== height) {
            throw new Error("The rendered frame changed size.");
          }
          return frame;
        },
      },
    });
    signal?.throwIfAborted();
    if (!conversion.isValid || !conversion.utilizedTracks.includes(video)) {
      throw new Error("The browser cannot convert this video format.");
    }
    if (!transparent && audio && !conversion.utilizedTracks.includes(audio)) {
      throw new Error("The browser cannot convert this audio track.");
    }
    for (const track of output.tracks) {
      // Conversion copies track labels separately from file-level tags.
      delete track.metadata.name;
      delete track.metadata.languageCode;
      if (track.isVideoTrack()) track.metadata.canBeTransparent = transparent;
    }
    conversion.onProgress = (progress) => onProgress?.(Math.min(progress, 0.99));
    await conversion.execute();
    signal?.throwIfAborted();
    if (!frames) throw new Error("The video contained no decodable frames.");
    const blob = result.blob(transparent ? "video/webm" : "video/mp4");
    if (!transparent && audio) await checkAudio(blob);
    signal?.throwIfAborted();
    onProgress?.(1);
    return blob;
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
    input.dispose();
    canvas.width = canvas.height = 0;
    if (output && output.state !== "finalized") await output.cancel();
  }
}
