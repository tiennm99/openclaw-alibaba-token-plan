import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { createProviderApiKeyAuthMethod } from "openclaw/plugin-sdk/provider-auth";
import { KEY_ENV_VARS, PROVIDER_ID } from "./src/client.js";
import { buildImageProvider } from "./src/image.js";
import { buildVideoProvider } from "./src/video.js";

export default definePluginEntry({
  id: PROVIDER_ID,
  name: "Alibaba Token Plan",
  description: "Image and video generation on an Alibaba Cloud Model Studio Token Plan",
  register(api) {
    api.registerProvider({
      id: PROVIDER_ID,
      label: "Alibaba Token Plan",
      envVars: KEY_ENV_VARS,
      auth: [
        createProviderApiKeyAuthMethod({
          providerId: PROVIDER_ID,
          methodId: "api-key",
          label: "Alibaba Token Plan API key",
          optionKey: "alibabaTokenPlanApiKey",
          flagName: "--alibaba-token-plan-api-key",
          envVar: KEY_ENV_VARS[0],
          promptMessage: "Enter the Token Plan API key (sk-sp-...)",
          wizard: {
            choiceId: "alibaba-token-plan-api-key",
            choiceLabel: "Alibaba Token Plan API key",
            groupId: "alibaba-token-plan",
            groupLabel: "Alibaba Token Plan",
            groupHint: "Image and video generation",
            onboardingScopes: ["image-generation"],
          },
        }),
      ],
    });
    // Read when used: metadata-only loads have no runtime.
    const modelAuth = () => api.runtime.modelAuth;
    api.registerImageGenerationProvider(buildImageProvider(modelAuth));
    api.registerVideoGenerationProvider(buildVideoProvider(modelAuth));
  },
});
