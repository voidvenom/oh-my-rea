/**
 * Air-gap / offline preset: one place that decides whether omr may touch a non-loopback network. When offline,
 * only loopback endpoints (a local model server, the loopback browser/CDP ports) are reachable; registry checks,
 * models.dev lookups, provider catalogs and proxies are skipped, and nothing is billed for a blocked attempt.
 */
const IPV4_LOOPBACK_RE = /^127(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

export const isLoopbackHost = (hostname: string): boolean => {
  const host = hostname.toLowerCase();
  return host === "localhost" || host === "[::1]" || host === "::1" || IPV4_LOOPBACK_RE.test(host);
};

export const OFFLINE_ENV_KEYS = ["OMR_OFFLINE", "OMR_AIRGAP"] as const;

/** Apply offline/air-gap toggle consistently across both OMR_OFFLINE and OMR_AIRGAP. */
export const setOfflineEnv = (env: NodeJS.ProcessEnv, enabled: boolean): void => {
  env["OMR_OFFLINE"] = enabled ? "1" : "0";
  delete env["OMR_AIRGAP"];
  if (enabled) env["OMR_NO_UPDATE_CHECK"] = "1";
};

const TRUTHY = new Set(["1", "true", "yes", "on"]);
const FALSY = new Set(["0", "false", "no", "off"]);

export const parseTruthyEnv = (raw: string | undefined): boolean => TRUTHY.has((raw ?? "").trim().toLowerCase());

const explicit = (env: NodeJS.ProcessEnv): boolean | null => {
  let result: boolean | null = null;
  for (const key of OFFLINE_ENV_KEYS) {
    const value = (env[key] ?? "").trim().toLowerCase();
    if (TRUTHY.has(value)) return true;
    if (FALSY.has(value)) result = false;
  }
  return result;
};

/** Explicit env (truthy or falsy) beats the saved `offline` setting. */
export const isOfflineMode = (
  env: NodeJS.ProcessEnv = process.env,
  stored?: Record<string, unknown> | null,
): boolean => {
  const fromEnv = explicit(env);
  if (fromEnv !== null) return fromEnv;
  return stored?.["offline"] === true;
};

export type OfflineSource = "cli" | "env" | "config" | "off";

export const offlineModeSource = (
  env: NodeJS.ProcessEnv,
  stored: Record<string, unknown> | null | undefined,
  cliFlag = false,
): OfflineSource => {
  const fromEnv = explicit(env);
  if (fromEnv === false) return "off";
  if (cliFlag) return "cli";
  if (fromEnv === true) return "env";
  return stored?.["offline"] === true ? "config" : "off";
};

export const isLoopbackUrl = (rawUrl: string): boolean => {
  try {
    return isLoopbackHost(new URL(rawUrl).hostname);
  } catch {
    return false;
  }
};

export class AirgapBlockedError extends Error {
  /** Never charged against the token budget: nothing was sent. */
  readonly unbilled = true;
  readonly code = "airgap_blocked";
  constructor(readonly target: string, readonly surface: string) {
    super(
      `Offline/air-gap mode blocks ${surface} access to ${hostOf(target)}. Use a local loopback endpoint (127.0.0.1 / localhost, e.g. Ollama, LM Studio, vLLM, llama.cpp), run with --no-model, or turn it off with /offline off.`,
    );
    this.name = "AirgapBlockedError";
  }
}

const hostOf = (url: string): string => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

export const assertLoopbackAllowed = (
  url: string,
  surface: string,
  env: NodeJS.ProcessEnv = process.env,
  stored?: Record<string, unknown> | null,
): void => {
  if (isOfflineMode(env, stored) && !isLoopbackUrl(url)) throw new AirgapBlockedError(url, surface);
};

export interface OfflineSummary {
  readonly enabled: boolean;
  readonly source: OfflineSource;
  readonly active_endpoint: string | null;
  readonly active_endpoint_loopback: boolean | null;
  readonly blocked_surfaces: readonly string[];
}

const BLOCKED_SURFACES = [
  "npm registry update checks",
  "models.dev context-window lookups",
  "non-loopback provider catalogs and model endpoints",
  "HTTP/SOCKS proxies",
  "browser, Camofox and Tor network access",
  "script network access and remote image URLs",
] as const;

export const buildOfflineSummary = (
  env: NodeJS.ProcessEnv,
  activeBaseUrl: string | null,
  cliFlag = false,
  stored?: Record<string, unknown> | null,
  sourceOverride?: OfflineSource | null,
): OfflineSummary => {
  const source = sourceOverride ?? offlineModeSource(env, stored, cliFlag);
  const enabled = source !== "off";
  return {
    enabled,
    source,
    active_endpoint: activeBaseUrl,
    active_endpoint_loopback: activeBaseUrl ? isLoopbackUrl(activeBaseUrl) : null,
    blocked_surfaces: enabled ? BLOCKED_SURFACES : [],
  };
};
