import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { envValue, findOnPath, hostPath, type Invocation } from "./platform.js";

export { findOnPath } from "./platform.js";

/** npm's REA .cmd shim points to this package entry. Resolve it without invoking cmd.exe. */
export const reaInvocation = (launcher: string, args: readonly string[], platform = process.platform,
  node = process.execPath, exists = existsSync): Invocation | undefined => {
  const path = hostPath(platform);
  if (/\.(?:mjs|cjs|js)$/i.test(launcher)) return { command: node, args: [launcher, ...args] };
  if (platform !== "win32" || !/\.(?:cmd|bat)$/i.test(launcher)) return { command: launcher, args: [...args] };
  if (!/^rea(?:-agents)?\.cmd$/i.test(path.basename(launcher))) return undefined;
  const entry = path.join(path.dirname(launcher), "node_modules", "rea-agents", "scripts", "rea.mjs");
  return exists(entry) ? { command: node, args: [entry, ...args] } : undefined;
};

const checkoutCandidates = [
  fileURLToPath(new URL("../../scripts/rea.mjs", import.meta.url)),
  fileURLToPath(new URL("../../rea/scripts/rea.mjs", import.meta.url)),
];

export type ReaLauncherSource = "env" | "checkout" | "path";

export interface ReaLauncher {
  readonly path: string;
  readonly source: ReaLauncherSource;
}

/** Setup, update checks and MCP use the same launcher order: explicit env override, PATH install, then sibling checkout fallback. */
export const resolveReaLauncher = (env: NodeJS.ProcessEnv): ReaLauncher | undefined => {
  const override = envValue(env, "OMR_REA_COMMAND");
  if (override) return { path: process.platform === "win32" && !hostPath().isAbsolute(override)
    ? findOnPath(override, env) ?? override : override, source: "env" };
  const installed = findOnPath("rea", env);
  if (installed) return { path: installed, source: "path" };
  const checkout = checkoutCandidates.find(candidate => existsSync(candidate));
  return checkout ? { path: checkout, source: "checkout" } : undefined;
};

/** Resolve the REA checkout root directory from a `scripts/rea.mjs` (or fallback) launcher path. */
export const reaCheckoutRoot = (launcherPath: string, platform = process.platform): string => {
  const path = hostPath(platform);
  if (/^rea\.mjs$/i.test(path.basename(launcherPath)) && /^scripts$/i.test(path.basename(path.dirname(launcherPath)))) {
    return path.dirname(path.dirname(launcherPath));
  }
  return path.dirname(launcherPath);
};
