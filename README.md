# openclaw-alibaba-token-plan

An [OpenClaw](https://github.com/openclaw/openclaw) plugin that generates images
and videos on an
[Alibaba Cloud Model Studio Token Plan](https://www.alibabacloud.com/help/en/model-studio/token-plan-overview).
It adds an `alibaba-token-plan` provider to OpenClaw's own `image_generate` and
`video_generate` tools. It is not an official Alibaba or OpenClaw project.

## Quick start

You need OpenClaw 2026.12.21 or later and a Token Plan key (`sk-sp-...`).

1. Install the plugin:

   ```sh
   git clone https://github.com/tiennm99/openclaw-alibaba-token-plan
   cd openclaw-alibaba-token-plan
   npm pack
   openclaw plugins install npm-pack:./openclaw-alibaba-token-plan-0.1.0.tgz --force --accept-capabilities
   ```

   `--force` is OpenClaw's confirmation for a package from outside ClawHub.

2. Set `ALIBABA_TOKEN_PLAN_API_KEY` in the Gateway's environment, for example in
   `~/.openclaw/.env`. `QWEN_TOKEN_PLAN_API_KEY`, which the official Qwen plugin
   uses, works too.

3. Choose the default models in `~/.openclaw/openclaw.json`, then restart the
   Gateway:

   ```json5
   {
     agents: {
       defaults: {
         mediaModels: {
           image: { primary: "alibaba-token-plan/qwen-image-3.0-pro" },
           video: { primary: "alibaba-token-plan/happyhorse-1.1-t2v" },
         },
       },
     },
   }
   ```

Try it from the command line:

```sh
openclaw infer image generate --model alibaba-token-plan/qwen-image-3.0-pro \
  --prompt "A lighthouse at dusk, anime style" --output lighthouse.png
```

For chat on the same plan, use the official
[Qwen plugin](https://docs.openclaw.ai/providers/qwen).

## Models

| Model | Makes | Inputs |
| --- | --- | --- |
| `qwen-image-3.0-pro` (default) | Images | Text, up to 3 images |
| `qwen-image-2.0-pro`, `qwen-image-2.0` | Images | The same; Team plan only |
| `wan2.7-image-pro`, `wan2.7-image` | Images | Text, up to 9 images |
| `happyhorse-1.1-t2v` (default) | Videos, 3-15 s | Text; with images it switches to one of the next two |
| `happyhorse-1.1-i2v` | Videos, 3-15 s | A first frame |
| `happyhorse-1.1-r2v` | Videos, 3-15 s | Up to 9 reference images |
| `wan3.0-video` | Videos, 2-30 s | Text, first and last frame, or reference images, videos and audio |
| `happywan` | Videos, 2-45 s | The same kinds of input as `wan3.0-video` |

Reference videos and audio must be public URLs. Images may be local files.

## Good to know

- **Credits:** every image and video uses plan credits, and video uses far more.
  Videos default to 5 seconds at 720P. The plugin never sends a generation
  request twice on its own, but OpenClaw tries any fallback models you set. It
  waits up to 15 minutes for a video; one that takes longer may still use credits.
- **Plan terms:** a Token Plan is for
  [interactive use](https://www.alibabacloud.com/help/en/model-studio/token-plan-overview).
  OpenClaw's docs warn that scheduled jobs and unattended scripts can get the
  subscription suspended or the key revoked.
- **What leaves your machine:** the prompt, the source media and the key go to
  the Token Plan host only. The plugin has no telemetry.
- **Region:** Singapore is the default. For a Beijing key, set
  `models.providers["alibaba-token-plan"]` to
  `{ baseUrl: "https://token-plan.cn-beijing.maas.aliyuncs.com", models: [] }`.

## Development

```sh
npm ci --ignore-scripts
npm run lint && npm run typecheck && npm test
```

The tests use a local fake API and no credits.

## Licence

[Apache-2.0](LICENSE)
