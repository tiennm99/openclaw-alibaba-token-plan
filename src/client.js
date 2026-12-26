import {
  isProviderApiKeyConfiguredAsync,
  resolveProviderAuthProfileApiKey,
} from "openclaw/plugin-sdk/provider-auth";
import {
  fetchWithSsrFGuard,
  ssrfPolicyFromAllowPrivateNetwork,
} from "openclaw/plugin-sdk/ssrf-runtime";

/** @typedef {import("openclaw/plugin-sdk/plugin-entry").OpenClawPluginApi} PluginApi */
/** @typedef {Parameters<PluginApi["registerImageGenerationProvider"]>[0]} ImageProvider */
/** @typedef {Parameters<PluginApi["registerVideoGenerationProvider"]>[0]} VideoProvider */
/** @typedef {Parameters<ImageProvider["generateImage"]>[0]} ImageRequest */
/** @typedef {Parameters<VideoProvider["generateVideo"]>[0]} VideoRequest */
/** @typedef {PluginApi["runtime"]["modelAuth"]} ModelAuth */
/** @typedef {{ timeoutMs?: number, signal?: AbortSignal }} CallOptions */

export const PROVIDER_ID = "alibaba-token-plan";
export const KEY_ENV_VARS = ["ALIBABA_TOKEN_PLAN_API_KEY", "QWEN_TOKEN_PLAN_API_KEY"];
export const DEFAULT_BASE_URL = "https://token-plan.ap-southeast-1.maas.aliyuncs.com";

const MB = 1024 * 1024;
const MAX_JSON_BYTES = 4 * MB;
const DOWNLOAD_ATTEMPTS = 3;
const DOWNLOAD_TIMEOUT_MS = 120_000;

/** A failed request that says nothing about the job it asked about. */
export class TransientError extends Error {}

/**
 * The host to call. Only the origin of a configured URL is used, so the chat URL
 * Alibaba documents (".../compatible-mode/v1") works here too.
 * @param {string | undefined} configured
 */
export function resolveOrigin(configured) {
  const value = configured?.trim();
  if (!value) {
    return DEFAULT_BASE_URL;
  }
  const url = URL.parse(value);
  if (url?.protocol !== "https:" && url?.protocol !== "http:") {
    throw new Error(`models.providers.${PROVIDER_ID}.baseUrl is not a valid URL.`);
  }
  return url.origin;
}

/**
 * @param {Response} response
 * @param {number} maxBytes
 */
async function readBytes(response, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.length;
    if (size > maxBytes) {
      throw new Error(`The response is over ${maxBytes / MB} MB.`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** @param {any} data */
export function errorDetail(data) {
  return [data?.code, data?.message].filter(Boolean).join(": ") || "no details given";
}

/**
 * `openclaw infer` does not look up the environment variables of a separately
 * installed plugin, so the plugin reads its own when OpenClaw finds no key.
 */
function envKey() {
  return KEY_ENV_VARS.map((name) => process.env[name]?.trim()).find(Boolean);
}

/** @param {{ cfg?: VideoRequest["cfg"], agentDir?: string }} ctx */
export async function isConfigured(ctx) {
  return (
    (await isProviderApiKeyConfiguredAsync({ provider: PROVIDER_ID, ...ctx })) || Boolean(envKey())
  );
}

/**
 * @param {Pick<VideoRequest, "cfg" | "agentDir">} req
 * @param {ModelAuth} modelAuth
 */
async function resolveKey({ cfg, agentDir }, modelAuth) {
  // The runtime helper does not see one agent's own saved key, so look there first.
  const saved = agentDir
    ? await resolveProviderAuthProfileApiKey({ provider: PROVIDER_ID, cfg, agentDir })
    : undefined;
  if (saved) {
    return saved;
  }
  try {
    const { apiKey } = await modelAuth.resolveApiKeyForProvider({ provider: PROVIDER_ID, cfg });
    if (apiKey) {
      return apiKey;
    }
  } catch (error) {
    if (!envKey()) {
      throw error;
    }
  }
  const key = envKey();
  if (!key) {
    throw new Error(`Alibaba Token Plan API key missing. Set ${KEY_ENV_VARS[0]}.`);
  }
  return key;
}

/**
 * An authenticated client for the Token Plan's native API.
 * @param {Pick<VideoRequest, "cfg" | "agentDir">} req
 * @param {ModelAuth} modelAuth
 */
export async function createClient(req, modelAuth) {
  const config = req.cfg?.models?.providers?.[PROVIDER_ID];
  const origin = resolveOrigin(config?.baseUrl);
  const policy = ssrfPolicyFromAllowPrivateNetwork(config?.request?.allowPrivateNetwork);

  const key = await resolveKey(req, modelAuth);

  /**
   * Send one request, without retries: a repeated submit could be billed twice.
   * @param {"GET" | "POST"} method
   * @param {string} path
   * @param {CallOptions & { body?: unknown, async?: boolean }} options
   * @returns {Promise<any>}
   */
  async function call(method, path, { body, async = false, timeoutMs, signal }) {
    let status;
    let data;
    try {
      const { response, release } = await fetchWithSsrFGuard({
        url: `${origin}/api/v1${path}`,
        init: {
          method,
          headers: {
            Authorization: `Bearer ${key}`,
            ...(body ? { "Content-Type": "application/json" } : {}),
            ...(async ? { "X-DashScope-Async": "enable" } : {}),
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
        },
        // A redirect could carry the key to another address, so none is followed.
        maxRedirects: 0,
        timeoutMs,
        signal,
        policy,
        auditContext: "alibaba-token-plan",
      });
      try {
        status = response.status;
        data = await readBytes(response, MAX_JSON_BYTES);
      } finally {
        await release();
      }
    } catch (error) {
      signal?.throwIfAborted();
      throw new TransientError(
        `Alibaba Token Plan request failed: ${error instanceof Error ? error.message : error}`,
        { cause: error },
      );
    }
    let payload;
    try {
      payload = JSON.parse(data.toString("utf8"));
    } catch {
      payload = undefined;
    }
    if (status >= 200 && status < 300 && payload && !payload.code) {
      return payload;
    }
    const Kind = status === 429 || status >= 500 ? TransientError : Error;
    throw new Kind(`Alibaba Token Plan returned HTTP ${status}: ${errorDetail(payload)}`);
  }

  /**
   * Download a result. The key is never sent, and a retry costs nothing.
   * @param {string} url
   * @param {CallOptions & { maxBytes: number }} options
   */
  async function download(url, { maxBytes, timeoutMs = DOWNLOAD_TIMEOUT_MS, signal }) {
    for (let attempt = 1; ; attempt += 1) {
      try {
        const { response, release } = await fetchWithSsrFGuard({
          url,
          timeoutMs,
          signal,
          policy,
          auditContext: "alibaba-token-plan-download",
        });
        try {
          if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
          }
          return await readBytes(response, maxBytes);
        } finally {
          await release();
        }
      } catch (error) {
        signal?.throwIfAborted();
        if (attempt >= DOWNLOAD_ATTEMPTS) {
          throw error;
        }
      }
    }
  }

  return { call, download };
}

/**
 * A source image as the API takes it: a public URL, or a data URL for local bytes.
 * @param {{ url?: string, buffer?: Buffer, mimeType?: string }} image
 * @param {number} maxMb
 */
export function imageSource(image, maxMb) {
  const url = image.url?.trim();
  if (url) {
    return url;
  }
  if (!image.buffer?.length) {
    throw new Error("A reference image has no data.");
  }
  if (image.buffer.length > maxMb * MB) {
    throw new Error(`A reference image is over the ${maxMb} MB limit.`);
  }
  return `data:${image.mimeType || "image/png"};base64,${image.buffer.toString("base64")}`;
}
