import { createClient, imageSource, isConfigured, PROVIDER_ID } from "./client.js";

/** @typedef {import("./client.js").ImageProvider} ImageGenerationProvider */
/** @typedef {import("./client.js").ImageRequest} ImageGenerationRequest */
/** @typedef {"1K" | "2K" | "4K"} Resolution */
/**
 * @typedef {object} ImageModel
 * @property {number} maxCount
 * @property {number} maxInputImages
 * @property {number} maxInputMb
 * @property {Resolution[]} resolutions
 * @property {boolean} namedSize Takes "1K" or "2K" as the size, which keeps an edited image's shape.
 */

const DEFAULT_MODEL = "qwen-image-3.0-pro";
const DEFAULT_TIMEOUT_MS = 300_000;
const ASPECT_RATIOS = ["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "4:5", "5:4", "21:9"];
const MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024;
const EDGE = { "1K": 1024, "2K": 2048, "4K": 4096 };

/** @type {Omit<ImageModel, "resolutions">} */
const QWEN = { maxCount: 4, maxInputImages: 3, maxInputMb: 10, namedSize: false };
/** @type {Omit<ImageModel, "resolutions">} */
const WAN = { maxCount: 4, maxInputImages: 9, maxInputMb: 20, namedSize: true };

/** @type {Record<string, ImageModel>} */
export const IMAGE_MODELS = {
  "qwen-image-3.0-pro": { ...QWEN, resolutions: ["1K", "2K"] },
  "qwen-image-2.0-pro": { ...QWEN, resolutions: ["1K", "2K"] },
  "qwen-image-2.0": { ...QWEN, resolutions: ["1K", "2K"] },
  "wan2.7-image-pro": { ...WAN, resolutions: ["1K", "2K", "4K"] },
  "wan2.7-image": { ...WAN, resolutions: ["1K", "2K"] },
};

/**
 * @param {ImageModel} model
 * @returns {ImageGenerationProvider["capabilities"]}
 */
function capabilities(model) {
  const mode = { maxCount: model.maxCount, supportsSize: true, supportsAspectRatio: true };
  return {
    generate: { ...mode, supportsResolution: true },
    edit: {
      ...mode,
      enabled: true,
      maxInputImages: model.maxInputImages,
      // Without a named size, a resolution alone would force the edit into a square.
      supportsResolution: model.namedSize,
    },
    geometry: { aspectRatios: ASPECT_RATIOS, resolutions: model.resolutions },
  };
}

/**
 * The API's size, or undefined to let the model choose.
 * @param {ImageModel} model
 * @param {Pick<ImageGenerationRequest, "size" | "aspectRatio" | "resolution" | "inputImages">} req
 */
export function resolveSize(model, req) {
  const size = req.size?.trim();
  if (size && size !== "auto") {
    if (!/^\d+[x*]\d+$/iu.test(size)) {
      throw new Error(`Image size must be WIDTHxHEIGHT, not "${size}".`);
    }
    return size.replace(/x/iu, "*");
  }
  const editing = Boolean(req.inputImages?.length);
  const ratio = req.aspectRatio?.trim();
  if (!ratio && !req.resolution) {
    return undefined;
  }
  if (req.resolution === "4K" && (editing || !model.resolutions.includes("4K"))) {
    throw new Error("4K is available only for text-to-image with wan2.7-image-pro.");
  }
  if (!ratio && editing) {
    return model.namedSize ? req.resolution : undefined;
  }
  const [width, height] = (ratio ?? "1:1").split(":").map(Number);
  if (!(width > 0 && height > 0)) {
    throw new Error(`Image aspect ratio must be W:H, not "${ratio}".`);
  }
  const edge = EDGE[req.resolution ?? "1K"];
  // Rounding down keeps the area within the model's limit.
  const side = (/** @type {number} */ part, /** @type {number} */ other) =>
    Math.floor((edge * Math.sqrt(part / other)) / 16) * 16;
  return `${side(width, height)}*${side(height, width)}`;
}

/**
 * @param {ImageGenerationRequest} req
 * @returns {Record<string, unknown> & { model: string }}
 */
export function buildImageBody(req) {
  const id = req.model || DEFAULT_MODEL;
  const model = IMAGE_MODELS[id];
  if (!model) {
    throw new Error(`Unknown image model "${id}". Use one of: ${Object.keys(IMAGE_MODELS).join(", ")}.`);
  }
  const prompt = req.prompt.trim();
  if (!prompt) {
    throw new Error("An image prompt is required.");
  }
  const images = req.inputImages ?? [];
  if (images.length > model.maxInputImages) {
    throw new Error(`${id} takes at most ${model.maxInputImages} reference images.`);
  }
  const size = resolveSize(model, req);
  return {
    model: id,
    input: {
      messages: [
        {
          role: "user",
          content: [
            ...images.map((image) => ({ image: imageSource(image, model.maxInputMb) })),
            { text: prompt },
          ],
        },
      ],
    },
    parameters: { n: req.count ?? 1, watermark: false, ...(size ? { size } : {}) },
  };
}

/**
 * @param {any} payload
 * @returns {string[]}
 */
export function imageUrls(payload) {
  /** @type {any[]} */
  const choices = payload?.output?.choices ?? [];
  return choices
    .flatMap((choice) => choice?.message?.content ?? [])
    .map((item) => item?.image)
    .filter((url) => typeof url === "string" && url);
}

/** @param {Buffer} bytes */
export function imageType(bytes) {
  if (bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) {
    return { mimeType: "image/jpeg", extension: "jpg" };
  }
  if (bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") {
    return { mimeType: "image/webp", extension: "webp" };
  }
  if (bytes.toString("latin1", 1, 4) === "PNG") {
    return { mimeType: "image/png", extension: "png" };
  }
  throw new Error("The download is not an image.");
}

/**
 * @param {() => import("./client.js").ModelAuth} modelAuth
 * @returns {ImageGenerationProvider}
 */
export function buildImageProvider(modelAuth) {
  return {
    id: PROVIDER_ID,
    label: "Alibaba Token Plan",
    defaultModel: DEFAULT_MODEL,
    defaultTimeoutMs: DEFAULT_TIMEOUT_MS,
    models: Object.keys(IMAGE_MODELS),
    isConfiguredAsync: isConfigured,
    capabilities: capabilities(IMAGE_MODELS[DEFAULT_MODEL]),
    capabilitiesByModel: Object.fromEntries(
      Object.entries(IMAGE_MODELS).map(([id, model]) => [id, capabilities(model)]),
    ),
    async generateImage(req) {
      const body = buildImageBody(req);
      const client = await createClient(req, modelAuth());
      const payload = await client.call(
        "POST",
        "/services/aigc/multimodal-generation/generation",
        { body, timeoutMs: req.timeoutMs ?? DEFAULT_TIMEOUT_MS, signal: req.signal },
      );
      const urls = imageUrls(payload);
      if (!urls.length) {
        throw new Error("Alibaba Token Plan returned no image.");
      }
      const images = await Promise.all(
        urls.map(async (url, index) => {
          try {
            const buffer = await client.download(url, {
              maxBytes: MAX_DOWNLOAD_BYTES,
              signal: req.signal,
            });
            const { mimeType, extension } = imageType(buffer);
            return { buffer, mimeType, fileName: `image-${index + 1}.${extension}` };
          } catch (error) {
            req.signal?.throwIfAborted();
            // The image is already paid for, so say where it is.
            throw new Error(
              `The image was generated but could not be downloaded. Its link works for 24 hours: ${url}`,
              { cause: error },
            );
          }
        }),
      );
      return { images, model: body.model };
    },
  };
}
