import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { buildImageProvider } from "../src/image.js";
import { buildVideoProvider } from "../src/video.js";

const PNG = Buffer.from("89504e470d0a1a0a", "hex");
const KEY = "test-key";
/** @type {{ method?: string, url: string, auth?: string, async?: string, body: any }[]} */
let requests = [];
/** @type {Record<string, (response: import("node:http").ServerResponse) => void>} */
let routes = {};
/** @type {string} */
let home;
let origin = "";

const server = createServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const url = request.url ?? "";
  requests.push({
    method: request.method,
    url,
    auth: request.headers.authorization,
    async: /** @type {string | undefined} */ (request.headers["x-dashscope-async"]),
    body: chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined,
  });
  const route = routes[url];
  if (route) route(response);
  else response.writeHead(404).end();
});

/** @param {unknown} value */
const json = (value, status = 200) =>
  /** @param {import("node:http").ServerResponse} response */ (response) => {
    response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
  };
/** @param {Buffer} bytes */
const bytes = (bytes) =>
  /** @param {import("node:http").ServerResponse} response */ (response) => {
    response.end(bytes);
  };

const IMAGE = "/api/v1/services/aigc/multimodal-generation/generation";
const VIDEO = "/api/v1/services/aigc/video-generation/video-synthesis";
const TASK = "/api/v1/tasks/t1";
const auth = /** @type {any} */ (() => ({ resolveApiKeyForProvider: async () => ({ apiKey: KEY }) }));
const noAuth = /** @type {any} */ (
  () => ({
    resolveApiKeyForProvider: async () => {
      throw new Error("No API key found");
    },
  })
);
const images = buildImageProvider(auth);
const videos = buildVideoProvider(auth, { pollIntervalMs: 5 });

/** @param {object} [fields] */
const req = (fields) =>
  /** @type {any} */ ({
    prompt: "a cat",
    cfg: {
      models: {
        providers: {
          "alibaba-token-plan": { baseUrl: origin, models: [], request: { allowPrivateNetwork: true } },
        },
      },
    },
    ...fields,
  });
/** @param {string} url */
const count = (url) => requests.filter((request) => request.url === url).length;

before(async () => {
  home = await mkdtemp(join(tmpdir(), "token-plan-test-"));
  process.env.OPENCLAW_HOME = home;
  process.env.OPENCLAW_STATE_DIR = join(home, "state");
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  origin = `http://127.0.0.1:${/** @type {import("node:net").AddressInfo} */ (server.address()).port}`;
});
beforeEach(() => {
  delete process.env.ALIBABA_TOKEN_PLAN_API_KEY;
  delete process.env.QWEN_TOKEN_PLAN_API_KEY;
  requests = [];
  routes = {};
});
after(async () => {
  server.closeAllConnections();
  server.close();
  await rm(home, { recursive: true, force: true });
});

const imageResult = () => ({
  output: { choices: [{ message: { content: [{ image: `${origin}/out.png` }] } }] },
});

test("generates an image and downloads it without the key", async () => {
  routes = { [IMAGE]: json(imageResult()), "/out.png": bytes(PNG) };
  const result = await images.generateImage(req());
  assert.deepEqual(result.images, [{ buffer: PNG, mimeType: "image/png", fileName: "image-1.png" }]);
  assert.equal(requests[0].auth, `Bearer ${KEY}`);
  assert.equal(requests[0].body.model, "qwen-image-3.0-pro");
  assert.equal(requests[1].auth, undefined);
});

test("reports an API error and does not send the request again", async () => {
  routes = { [IMAGE]: json({ code: "Throttling", message: "slow down" }, 429) };
  await assert.rejects(images.generateImage(req()), /HTTP 429: Throttling: slow down/);
  assert.equal(count(IMAGE), 1);
});

test("does not follow a redirect with the key", async () => {
  routes = { [IMAGE]: (response) => response.writeHead(307, { location: `${origin}/other` }).end() };
  await assert.rejects(images.generateImage(req()));
  assert.equal(count("/other"), 0);
});

test("gives the link of a paid image that cannot be downloaded", async () => {
  routes = { [IMAGE]: json(imageResult()) };
  await assert.rejects(images.generateImage(req()), /out\.png/);
  assert.equal(count("/out.png"), 3);
  assert.equal(count(IMAGE), 1);
});

test("waits for a video through a failed status check", async () => {
  const states = [
    json({ output: { task_status: "PENDING" } }),
    json({}, 503),
    json({ output: { task_status: "RUNNING" } }),
    json({ output: { task_status: "SUCCEEDED", video_url: `${origin}/out.mp4` } }),
  ];
  routes = {
    [VIDEO]: json({ output: { task_id: "t1", task_status: "PENDING" } }),
    [TASK]: (response) => states.shift()?.(response),
    "/out.mp4": bytes(Buffer.from("video")),
  };
  const result = await videos.generateVideo(req());
  assert.equal(result.videos[0].buffer?.toString(), "video");
  assert.deepEqual(result.metadata, { taskId: "t1" });
  assert.equal(requests[0].async, "enable");
  assert.equal(count(VIDEO), 1);
});

test("returns the link of a paid video that cannot be downloaded", async () => {
  routes = {
    [VIDEO]: json({ output: { task_id: "t1" } }),
    [TASK]: json({ output: { task_status: "SUCCEEDED", video_url: `${origin}/gone.mp4` } }),
  };
  const result = await videos.generateVideo(req());
  assert.equal(result.videos[0].url, `${origin}/gone.mp4`);
});

test("reports a failed video task", async () => {
  routes = {
    [VIDEO]: json({ output: { task_id: "t1" } }),
    [TASK]: json({ output: { task_status: "FAILED", code: "DataInspectionFailed", message: "blocked" } }),
  };
  await assert.rejects(videos.generateVideo(req()), /t1 ended as FAILED: DataInspectionFailed: blocked/);
});

test("warns that a video that ran out of time may still use credits", async () => {
  routes = {
    [VIDEO]: json({ output: { task_id: "t1" } }),
    [TASK]: json({ output: { task_status: "RUNNING" } }),
  };
  await assert.rejects(videos.generateVideo(req({ timeoutMs: 40 })), /may still finish and use credits/);
});

test("falls back to its own environment variable", async () => {
  const provider = buildImageProvider(noAuth);
  await assert.rejects(provider.generateImage(req()), /No API key found/);
  assert.equal(await provider.isConfiguredAsync?.({}), false);

  process.env.QWEN_TOKEN_PLAN_API_KEY = "env-key";
  routes = { [IMAGE]: json(imageResult()), "/out.png": bytes(PNG) };
  assert.equal(await provider.isConfiguredAsync?.({}), true);
  await provider.generateImage(req());
  assert.equal(requests[0].auth, "Bearer env-key");
});
