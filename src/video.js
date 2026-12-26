import { setTimeout as sleep } from "node:timers/promises";
import { createClient, errorDetail, imageSource, isConfigured, PROVIDER_ID, TransientError } from "./client.js";

/** @typedef {import("./client.js").VideoProvider} VideoGenerationProvider */
/** @typedef {import("./client.js").VideoRequest} VideoGenerationRequest */
/** @typedef {VideoGenerationProvider["capabilities"]} Capabilities */
/**
 * @typedef {object} VideoModel
 * @property {[number, number]} duration Shortest and longest video, in seconds.
 * @property {string[]} ratios
 * @property {number} images Most reference images.
 * @property {number} videos
 * @property {number} audios
 * @property {number} maxInputMb
 * @property {boolean} [frames] Takes a first and a last frame.
 * @property {boolean} [audio] Can turn sound on or off.
 */

const DEFAULT_MODEL = "happyhorse-1.1-t2v";
const DEFAULT_TIMEOUT_MS = 900_000;
const DEFAULT_DURATION = 5;
// The API's own default is 1080P, which uses more credits.
const DEFAULT_RESOLUTION = "720P";
const POLL_INTERVAL_MS = 10_000;
const REQUEST_TIMEOUT_MS = 60_000;
const MAX_DOWNLOAD_BYTES = 256 * 1024 * 1024;
const RESOLUTIONS = ["480P", "720P", "1080P"];
const WAN_RATIOS = ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"];
const HAPPYHORSE_RATIOS = [...WAN_RATIOS, "9:21", "4:5", "5:4"];

/** @type {Record<string, VideoModel>} */
export const VIDEO_MODELS = {
  "happyhorse-1.1-t2v": { duration: [3, 15], ratios: HAPPYHORSE_RATIOS, images: 0, videos: 0, audios: 0, maxInputMb: 20 },
  "happyhorse-1.1-i2v": { duration: [3, 15], ratios: [], images: 1, videos: 0, audios: 0, maxInputMb: 20 },
  "happyhorse-1.1-r2v": { duration: [3, 15], ratios: HAPPYHORSE_RATIOS, images: 9, videos: 0, audios: 0, maxInputMb: 20 },
  "wan3.0-video": { duration: [2, 30], ratios: WAN_RATIOS, images: 10, videos: 5, audios: 5, maxInputMb: 20, frames: true, audio: true },
  happywan: { duration: [2, 45], ratios: WAN_RATIOS, images: 50, videos: 10, audios: 10, maxInputMb: 30, frames: true, audio: true },
};

/**
 * @param {string} id
 * @returns {Capabilities}
 */
export function videoCapabilities(id) {
  const model = VIDEO_MODELS[id];
  const [shortest, longest] = model.duration;
  const mode = {
    maxVideos: 1,
    maxDurationSeconds: longest,
    supportedDurationSeconds: Array.from({ length: longest - shortest + 1 }, (_, i) => shortest + i),
    resolutions: RESOLUTIONS,
    aspectRatios: model.ratios,
    supportsAspectRatio: model.ratios.length > 0,
    supportsResolution: true,
    supportsAudio: Boolean(model.audio),
    supportsWatermark: true,
  };
  // The text-to-video model hands image requests over to its two siblings.
  const images = id === DEFAULT_MODEL ? VIDEO_MODELS["happyhorse-1.1-r2v"].images : model.images;
  const roles = model.frames
    ? ["first_frame", "last_frame", "reference_image"]
    : id === "happyhorse-1.1-i2v"
      ? ["first_frame"]
      : id === "happyhorse-1.1-r2v"
        ? ["reference_image"]
        : ["first_frame", "reference_image"];
  const references = {
    maxInputImages: images,
    supportedImageRoles: roles,
    maxInputAudios: model.audios,
  };
  return {
    generate: mode,
    imageToVideo: { ...mode, ...references, enabled: true },
    videoToVideo: model.videos
      ? { ...mode, ...references, enabled: true, maxInputVideos: model.videos }
      : { enabled: false },
  };
}

/**
 * @param {string} kind
 * @param {{ url?: string }} asset
 */
function remoteUrl(kind, asset) {
  const url = asset.url?.trim() ?? "";
  if (!/^https?:\/\//iu.test(url)) {
    throw new Error(`A reference ${kind} must be a public http(s) URL; local files are not supported.`);
  }
  return url;
}

/**
 * @param {VideoGenerationRequest} req
 * @returns {{ model: string, input: Record<string, unknown>, parameters: Record<string, unknown> }}
 */
export function buildVideoBody(req) {
  let id = req.model || DEFAULT_MODEL;
  if (!VIDEO_MODELS[id]) {
    throw new Error(`Unknown video model "${id}". Use one of: ${Object.keys(VIDEO_MODELS).join(", ")}.`);
  }
  const prompt = req.prompt.trim();
  if (!prompt) {
    throw new Error("A video prompt is required.");
  }
  const images = req.inputImages ?? [];
  const videos = req.inputVideos ?? [];
  const audios = req.inputAudios ?? [];

  // One image with no stated role is the first frame, unless the model only takes references.
  const alone = images.length === 1 && !videos.length && !audios.length;
  const fallbackRole = alone && id !== "happyhorse-1.1-r2v" ? "first_frame" : "reference_image";
  const roles = images.map((image) => image.role?.trim() || fallbackRole);
  const hasFrame = roles.some((role) => role === "first_frame" || role === "last_frame");
  const hasReference = roles.includes("reference_image") || videos.length > 0 || audios.length > 0;

  if (id === DEFAULT_MODEL && images.length) {
    id = hasFrame ? "happyhorse-1.1-i2v" : "happyhorse-1.1-r2v";
  }
  const model = VIDEO_MODELS[id];
  if (hasFrame && hasReference) {
    throw new Error("First and last frames cannot be combined with reference media.");
  }
  for (const role of ["first_frame", "last_frame"]) {
    if (roles.filter((value) => value === role).length > 1) {
      throw new Error(`Only one ${role} image is allowed.`);
    }
  }
  const allowed = videoCapabilities(id).imageToVideo?.supportedImageRoles ?? [];
  const unsupported = roles.find((role) => !allowed.includes(role));
  if (unsupported) {
    throw new Error(`${id} does not take a ${unsupported} image.`);
  }
  if (roles.includes("last_frame") && !roles.includes("first_frame")) {
    throw new Error("A last frame needs a first frame.");
  }
  for (const [kind, count, limit] of /** @type {const} */ ([
    ["images", images.length, model.images],
    ["videos", videos.length, model.videos],
    ["audio clips", audios.length, model.audios],
  ])) {
    if (count > limit) {
      throw new Error(`${id} takes at most ${limit} reference ${kind}.`);
    }
  }
  if (id !== DEFAULT_MODEL && id.startsWith("happyhorse") && !images.length) {
    throw new Error(`${id} needs a reference image.`);
  }

  const duration = Math.round(req.durationSeconds ?? DEFAULT_DURATION);
  if (duration < model.duration[0] || duration > model.duration[1]) {
    throw new Error(`${id} makes videos of ${model.duration[0]} to ${model.duration[1]} seconds.`);
  }
  const resolution = (req.resolution ?? DEFAULT_RESOLUTION).toUpperCase();
  if (!RESOLUTIONS.includes(resolution)) {
    throw new Error(`Video resolution must be one of ${RESOLUTIONS.join(", ")}.`);
  }
  const ratio = req.aspectRatio?.trim();
  if (ratio && model.ratios.length && !model.ratios.includes(ratio)) {
    throw new Error(`${id} supports these aspect ratios: ${model.ratios.join(", ")}.`);
  }

  const media = [
    ...images.map((image, i) => ({ type: roles[i], url: imageSource(image, model.maxInputMb) })),
    ...videos.map((video) => ({ type: "reference_video", url: remoteUrl("video", video) })),
    ...audios.map((audio) => ({ type: "reference_audio", url: remoteUrl("audio clip", audio) })),
  ];
  return {
    model: id,
    input: { prompt, ...(media.length ? { media } : {}) },
    parameters: {
      resolution,
      duration,
      watermark: req.watermark ?? false,
      ...(ratio && model.ratios.length ? { ratio } : {}),
      ...(model.audio && typeof req.audio === "boolean" ? { audio: req.audio } : {}),
      ...(id === "happywan" && hasReference ? { reference_task_type: "reference" } : {}),
    },
  };
}

/**
 * Wait for a submitted task and return its output.
 * @param {Awaited<ReturnType<typeof createClient>>} client
 * @param {string} taskId
 * @param {{ deadline: number, pollIntervalMs: number }} options
 */
async function waitForTask(client, taskId, { deadline, pollIntervalMs }) {
  while (Date.now() < deadline) {
    await sleep(Math.min(pollIntervalMs, deadline - Date.now()));
    let output;
    try {
      const path = `/tasks/${encodeURIComponent(taskId)}`;
      ({ output } = await client.call("GET", path, { timeoutMs: REQUEST_TIMEOUT_MS }));
    } catch (error) {
      if (error instanceof TransientError) {
        continue; // The task is still running and already submitted, so keep waiting for it.
      }
      throw error;
    }
    const status = output?.task_status;
    if (status === "SUCCEEDED") {
      return output;
    }
    if (status !== "PENDING" && status !== "RUNNING") {
      throw new Error(`Alibaba Token Plan video task ${taskId} ended as ${status}: ${errorDetail(output)}`);
    }
  }
  throw new Error(
    `Alibaba Token Plan video task ${taskId} did not finish in time. ` +
      "It may still finish and use credits; do not submit it again right away.",
  );
}

/**
 * @param {() => import("./client.js").ModelAuth} modelAuth
 * @returns {VideoGenerationProvider}
 */
export function buildVideoProvider(modelAuth, { pollIntervalMs = POLL_INTERVAL_MS } = {}) {
  return {
    id: PROVIDER_ID,
    label: "Alibaba Token Plan",
    defaultModel: DEFAULT_MODEL,
    defaultTimeoutMs: DEFAULT_TIMEOUT_MS,
    models: Object.keys(VIDEO_MODELS),
    isConfiguredAsync: isConfigured,
    capabilities: videoCapabilities(DEFAULT_MODEL),
    catalogByModel: Object.fromEntries(
      Object.keys(VIDEO_MODELS).map((id) => [id, { capabilities: videoCapabilities(id) }]),
    ),
    resolveModelCapabilities: ({ model }) => (VIDEO_MODELS[model] ? videoCapabilities(model) : undefined),
    async generateVideo(req) {
      const body = buildVideoBody(req);
      const client = await createClient(req, modelAuth());
      const deadline = Date.now() + (req.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      const submitted = await client.call("POST", "/services/aigc/video-generation/video-synthesis", {
        body,
        async: true,
        timeoutMs: REQUEST_TIMEOUT_MS,
      });
      const taskId = submitted.output?.task_id;
      if (typeof taskId !== "string" || !taskId) {
        throw new Error("Alibaba Token Plan accepted the video but returned no task id.");
      }
      const { video_url: url } = await waitForTask(client, taskId, { deadline, pollIntervalMs });
      if (typeof url !== "string" || !url) {
        throw new Error(`Alibaba Token Plan video task ${taskId} finished without a video.`);
      }
      const video = { mimeType: "video/mp4", fileName: "video-1.mp4" };
      const metadata = { taskId };
      try {
        const buffer = await client.download(url, { maxBytes: MAX_DOWNLOAD_BYTES });
        return { videos: [{ ...video, buffer }], model: body.model, metadata };
      } catch {
        // The video is already paid for, and its link works for 24 hours.
        return { videos: [{ ...video, url }], model: body.model, metadata };
      }
    },
  };
}
