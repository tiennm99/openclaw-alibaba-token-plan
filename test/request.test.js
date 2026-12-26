import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_BASE_URL, imageSource, resolveOrigin } from "../src/client.js";
import { buildImageBody, IMAGE_MODELS, resolveSize } from "../src/image.js";
import { buildVideoBody, VIDEO_MODELS, videoCapabilities } from "../src/video.js";

/** @param {object} fields */
const image = (fields) =>
  buildImageBody(/** @type {any} */ ({ model: "", prompt: "a cat", ...fields }));
/** @param {object} fields */
const video = (fields) =>
  buildVideoBody(/** @type {any} */ ({ model: "", prompt: "a cat", ...fields }));

const png = { buffer: Buffer.from("x"), mimeType: "image/png" };
const remote = { url: "https://example.com/a.png" };

test("uses only the origin of a configured base URL", () => {
  assert.equal(resolveOrigin(undefined), DEFAULT_BASE_URL);
  assert.equal(
    resolveOrigin("https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1"),
    "https://token-plan.cn-beijing.maas.aliyuncs.com",
  );
  assert.throws(() => resolveOrigin("file:///etc/passwd"), /not a valid URL/);
});

test("builds a text-to-image request with the default model", () => {
  assert.deepEqual(image({}), {
    model: "qwen-image-3.0-pro",
    input: { messages: [{ role: "user", content: [{ text: "a cat" }] }] },
    parameters: { n: 1, watermark: false },
  });
});

test("puts reference images before the prompt", () => {
  const body = /** @type {any} */ (image({ inputImages: [png], count: 2 }));
  assert.deepEqual(body.input.messages[0].content, [
    { image: "data:image/png;base64,eA==" },
    { text: "a cat" },
  ]);
  assert.equal(body.parameters.n, 2);
});

test("refuses bad image requests before they cost credits", () => {
  assert.throws(() => image({ model: "nope" }), /Unknown image model/);
  assert.throws(() => image({ prompt: " " }), /prompt is required/);
  assert.throws(() => image({ inputImages: [png, png, png, png] }), /at most 3/);
  assert.throws(() => image({ size: "big" }), /WIDTHxHEIGHT/);
  assert.throws(() => image({ resolution: "4K" }), /4K/);
  assert.throws(() => imageSource({ buffer: Buffer.alloc(11 * 1024 * 1024) }, 10), /10 MB/);
});

test("resolves image sizes within each model's limits", () => {
  const qwen = IMAGE_MODELS["qwen-image-3.0-pro"];
  const wan = IMAGE_MODELS["wan2.7-image-pro"];
  assert.equal(resolveSize(qwen, {}), undefined);
  assert.equal(resolveSize(qwen, { size: "1536x1024" }), "1536*1024");
  assert.equal(resolveSize(qwen, { aspectRatio: "1:1" }), "1024*1024");
  assert.equal(resolveSize(wan, { resolution: "4K" }), "4096*4096");
  const edit = { inputImages: [png], resolution: /** @type {const} */ ("2K") };
  assert.equal(resolveSize(wan, edit), "2K");
  assert.equal(resolveSize(qwen, edit), undefined);
  for (const aspectRatio of ["16:9", "9:16", "21:9", "4:5"]) {
    const [w, h] = (resolveSize(qwen, { aspectRatio, resolution: "2K" }) ?? "").split("*").map(Number);
    assert.ok(w * h <= 2048 * 2048 && w * h > 1900 * 1900, `${aspectRatio}: ${w}*${h}`);
  }
});

test("defaults to a short 720P video without a watermark", () => {
  assert.deepEqual(video({}), {
    model: "happyhorse-1.1-t2v",
    input: { prompt: "a cat" },
    parameters: { resolution: "720P", duration: 5, watermark: false },
  });
});

test("hands image requests from the default model to its siblings", () => {
  const first = video({ inputImages: [remote], aspectRatio: "16:9" });
  assert.equal(first.model, "happyhorse-1.1-i2v");
  assert.deepEqual(first.input.media, [{ type: "first_frame", url: remote.url }]);
  assert.equal("ratio" in first.parameters, false);

  const references = video({ inputImages: [remote, png], aspectRatio: "9:16" });
  assert.equal(references.model, "happyhorse-1.1-r2v");
  assert.equal(references.parameters.ratio, "9:16");
});

test("builds a HappyWan reference request", () => {
  const body = video({
    model: "happywan",
    inputImages: [remote],
    inputVideos: [{ url: "https://example.com/v.mp4" }],
    inputAudios: [{ url: "https://example.com/a.mp3" }],
    audio: false,
  });
  assert.deepEqual(
    /** @type {any[]} */ (body.input.media).map((item) => item.type),
    ["reference_image", "reference_video", "reference_audio"],
  );
  assert.equal(body.parameters.reference_task_type, "reference");
  assert.equal(body.parameters.audio, false);
});

test("refuses bad video requests before they cost credits", () => {
  const first = { ...remote, role: "first_frame" };
  const last = { ...remote, role: "last_frame" };
  const clip = { url: "https://example.com/v.mp4" };
  assert.throws(() => video({ model: "nope" }), /Unknown video model/);
  assert.throws(() => video({ durationSeconds: 20 }), /3 to 15 seconds/);
  assert.throws(() => video({ resolution: "4K" }), /resolution/);
  assert.throws(() => video({ aspectRatio: "2:1" }), /aspect ratios/);
  assert.throws(() => video({ model: "happyhorse-1.1-i2v" }), /needs a reference image/);
  assert.throws(() => video({ inputVideos: [clip] }), /at most 0 reference videos/);
  assert.throws(() => video({ inputImages: [first, last] }), /last_frame/);
  assert.throws(() => video({ model: "happywan", inputImages: [last] }), /needs a first frame/);
  assert.throws(() => video({ model: "happywan", inputImages: [first], inputVideos: [clip] }), /combined/);
  assert.throws(() => video({ model: "happywan", inputVideos: [{ buffer: Buffer.from("x") }] }), /public/);
});

test("declares each video model's durations", () => {
  for (const [id, model] of Object.entries(VIDEO_MODELS)) {
    const durations = videoCapabilities(id).generate?.supportedDurationSeconds;
    assert.deepEqual([durations?.at(0), durations?.at(-1)], model.duration);
  }
});
