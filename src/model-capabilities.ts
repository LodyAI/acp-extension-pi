import { z } from "zod";

/** Pi's thinking levels, in `getSupportedThinkingLevels` order. */
const THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export const modelCapabilitySchema = z.object({
  provider: z.string(),
  id: z.string(),
  reasoning: z.boolean(),
  thinkingLevelMap: z
    .record(z.string(), z.union([z.string(), z.null()]))
    .optional(),
});

type ModelCapability = z.infer<typeof modelCapabilitySchema>;
type ThinkingCapability = Pick<
  ModelCapability,
  "reasoning" | "thinkingLevelMap"
>;

/** Mirrors Pi's `getSupportedThinkingLevels`; null marks a level unsupported. */
export function supportedThinkingLevels(model: ThinkingCapability): string[] {
  if (!model.reasoning) return ["off"];
  return THINKING_LEVELS.filter((level) => {
    const mapped = model.thinkingLevelMap?.[level];
    if (mapped === null) return false;
    if (level === "xhigh" || level === "max") return mapped !== undefined;
    return true;
  });
}

export const PI_ALLOWED_PROVIDERS_ENV = "LODY_PI_ALLOWED_PROVIDERS";

/** Optional comma-separated provider allowlist; unset keeps all Pi providers. */
export function parseAllowedProviders(
  env: NodeJS.ProcessEnv = process.env,
): ReadonlySet<string> | undefined {
  const raw = env[PI_ALLOWED_PROVIDERS_ENV];
  if (!raw) return undefined;
  const providers = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return providers.length > 0 ? new Set(providers) : undefined;
}

export function filterAllowedProviderModels<T extends { provider: string }>(
  models: readonly T[],
  allowedProviders: ReadonlySet<string> | undefined,
): T[] {
  if (!allowedProviders) return [...models];
  return models.filter((model) => allowedProviders.has(model.provider));
}

/** Builds `_meta.lody.modelCapabilities`, keyed by `provider/id`. */
export function buildModelCapabilitiesMeta(
  models: readonly ModelCapability[],
): Record<string, unknown> {
  return {
    lody: {
      modelCapabilities: {
        version: 1,
        models: Object.fromEntries(
          models.map((model): [string, { effortValues: string[] }] => [
            `${model.provider}/${model.id}`,
            { effortValues: supportedThinkingLevels(model) },
          ]),
        ),
      },
    },
  };
}
