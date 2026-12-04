/**
 * First-run setup and update management.
 *
 * omr is a client for REA, which must be installed globally (`rea-agents` on npm,
 * repository `morluto/rea`). This module detects REA, asks for consent before
 * installing it, and keeps both packages current. It never installs anything
 * without an explicit "yes" (or an explicit `omr setup` / `omr update` command)
 * and never sends anything but the public package name to the npm registry.
 */
import { execFile, spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { padEndAnsi, visibleWidth } from "./ansi.js";
import { resolveReaEnv } from "./env.js";
import type { I18n, LocalizedMessage } from "./i18n/index.js";
import { reaCheckoutRoot, reaInvocation, resolveReaLauncher, type ReaLauncher, type ReaLauncherSource } from "./reaLauncher.js";
import { findOnPath, npmInvocation, reaConfigPath, type Invocation } from "./platform.js";
import { isOfflineMode } from "./airgap.js";
import { replaceFile } from "./platformFs.js";
import { VERSION } from "./version.js";

export { findOnPath } from "./reaLauncher.js";

export const OMR_PACKAGE = "oh-my-rea";
export const REA_PACKAGE = "rea-agents";
export const REA_RELEASES_BASE_URL = "https://github.com/morluto/rea/releases/tag/rea-agents-";
/** `engines.node` of rea-agents; omr refuses to install a REA the running Node cannot start. */
const REA_NODE_RANGES: readonly [number, number, number][] = [[22, 23, 4], [24, 22, 1]];
const REA_NODE_MIN_MAJOR = 26;
const REA_NODE_MIN_MAJOR_RANGE: [number, number, number] = [26, 12, 1];
/**
 * Every interactive launch checks the registry in the background. This guard only stops a burst
 * of launches (scripts, tmux layouts, crash loops) from hammering the registry: a check that ran
 * less than a minute ago is reused instead of repeated.
 */
export const MIN_CHECK_INTERVAL_MS = 60 * 1000;
/** Short registry timeout; a slow or offline registry silently yields no notice. */
const REGISTRY_TIMEOUT_MS = 3_000;
const DEFAULT_REGISTRY = "https://registry.npmjs.org";

export type Version = readonly [number, number, number];

export const parseVersion = (raw: string): Version | null => {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(raw);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
};

export const compareVersions = (a: Version, b: Version): number =>
  a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

export const reaReleaseUrl = (version: string): string =>
  `${REA_RELEASES_BASE_URL}${version}`;

export const isMajorUpgrade = (installed: string, latest: string): boolean => {
  const from = parseVersion(installed);
  const to = parseVersion(latest);
  return from !== null && to !== null && to[0] > from[0];
};

const omrPackageRoot = (): string => {
  const raw = dirname(dirname(fileURLToPath(import.meta.url)));
  try { return realpathSync(raw); } catch { return raw; }
};

/** True when omr itself is running from a local git checkout rather than an installed package. */
export const isOmrCheckout = (root: string = omrPackageRoot()): boolean =>
  !/(?:^|[/\\])node_modules(?:[/\\]|$)/i.test(root) && existsSync(join(root, ".git"));

const shellDirArg = (dir: string): string =>
  (/\s/.test(dir) ? JSON.stringify(dir) : dir);

export const checkoutUpdateCommand = (dir: string, installCmd: "npm ci" | "npm install"): string =>
  `cd ${shellDirArg(dir)} && git pull && ${installCmd} && npm run build`;

const realpathSafeSync = (target: string): string => {
  try { return realpathSync(target); } catch { return target; }
};

const realpathSafe = async (target: string): Promise<string> => {
  try { return await realpath(target); } catch { return target; }
};

const sameBinaryPath = (a: string, b: string): boolean =>
  realpathSafeSync(a) === realpathSafeSync(b);

const reaPackageJsonPath = (resolvedEntry: string): string | null => {
  const file = basename(resolvedEntry);
  const parent = dirname(resolvedEntry);
  if (!/^rea\.mjs$/i.test(file) || !/^scripts$/i.test(basename(parent))) return null;
  return join(dirname(parent), "package.json");
};

const parseReaPackageVersion = (raw: string): string | null => {
  try {
    const pkg = JSON.parse(raw) as { name?: unknown; version?: unknown };
    if (pkg.name !== REA_PACKAGE || typeof pkg.version !== "string") return null;
    return parseVersion(pkg.version)?.join(".") ?? null;
  } catch {
    return null;
  }
};

const reaEntryPath = (launcherPath: string): string => {
  const invocation = reaInvocation(launcherPath, []);
  const entry = invocation?.args[0];
  return entry && /\.(?:mjs|cjs|js)$/i.test(entry) ? entry : launcherPath;
};

const readReaPackageVersionSync = (launcherPath: string): string | null => {
  const pkgPath = reaPackageJsonPath(realpathSafeSync(reaEntryPath(launcherPath)));
  if (!pkgPath) return null;
  try {
    return parseReaPackageVersion(readFileSync(pkgPath, "utf8"));
  } catch {
    return null;
  }
};

const readReaPackageVersion = async (launcherPath: string): Promise<string | null> => {
  const pkgPath = reaPackageJsonPath(await realpathSafe(reaEntryPath(launcherPath)));
  if (!pkgPath) return null;
  try {
    return parseReaPackageVersion(await readFile(pkgPath, "utf8"));
  } catch {
    return null;
  }
};

const reaSourceKey = (source: ReaLauncherSource): "setup.sourceEnv" | "setup.sourceCheckout" | "setup.sourcePath" =>
  source === "env" ? "setup.sourceEnv" : source === "checkout" ? "setup.sourceCheckout" : "setup.sourcePath";

export const formatReaIdentity = (
  rea: { readonly serverVersion?: string | null | undefined; readonly launcher?: ReaLauncher | undefined },
  t: I18n["t"],
): string | null => {
  const version = rea.serverVersion?.trim() || null;
  const launcher = rea.launcher;
  if (!version && !launcher) return null;
  if (!launcher) return version;
  const origin = `${t(reaSourceKey(launcher.source))}, ${launcher.path}`;
  return version ? `${version} (${origin})` : `(${origin})`;
};

/** `^22.23.4 || ^24.22.1 || >=26.12.1` */
export const nodeSatisfiesRea = (node: Version): boolean => {
  if (node[0] >= REA_NODE_MIN_MAJOR) return node[0] > REA_NODE_MIN_MAJOR || compareVersions(node, REA_NODE_MIN_MAJOR_RANGE) >= 0;
  return REA_NODE_RANGES.some((floor) => node[0] === floor[0] && compareVersions(node, floor) >= 0);
};

export const NODE_REQUIREMENT = "Node ^22.23.4, ^24.22.1 or >=26.12.1";

export type ReaStatus =
  | { readonly state: "ok"; readonly version: string | null; readonly source: ReaLauncherSource }
  | { readonly state: "missing" };

/** Blocking `rea --version`; ~1 s because REA itself is a large Node app. Never call it on the launch path. */
const readReaVersion = (command: string, env: NodeJS.ProcessEnv): string | null | undefined => {
  const invocation = reaInvocation(command, ["--version"]);
  if (!invocation) return undefined;
  const run = spawnSync(invocation.command, invocation.args, { env, encoding: "utf8", timeout: 8_000, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  if (run.error || run.status !== 0) return undefined;
  const parsed = parseVersion(run.stdout);
  return parsed ? parsed.join(".") : null;
};

/** Non-blocking `rea --version` for background refreshes; resolves `undefined` when REA cannot be run. */
const readReaVersionAsync = (command: string, env: NodeJS.ProcessEnv): Promise<string | null | undefined> =>
  new Promise((resolve) => {
    let out = "";
    let settled = false;
    const finish = (value: string | null | undefined): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const invocation = reaInvocation(command, ["--version"]);
    if (!invocation) { resolve(undefined); return; }
    const child = spawn(invocation.command, invocation.args, { env, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(undefined);
    }, 15_000);
    timer.unref();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { out += chunk; });
    child.once("error", () => finish(undefined));
    child.once("close", (code) => finish(code === 0 ? (parseVersion(out)?.join(".") ?? null) : undefined));
  });

/**
 * Resolves REA the same way `Rea.connect` launches it: env override, PATH, then sibling checkout fallback.
 * Fast and synchronous: PATH is searched, not executed. The version of a PATH install comes from the
 * update cache (keyed by binary path + mtime) and is `null` until a background refresh has recorded it.
 * A broken-but-present `rea` is therefore reported by the MCP connect error instead of by an upfront probe.
 */
export const detectRea = (env: NodeJS.ProcessEnv = process.env): ReaStatus => {
  const launcher = resolveReaLauncher(env);
  if (!launcher) return { state: "missing" };
  const version = cachedReaVersion(env, launcher.path) ??
    (launcher.source === "checkout" ? readReaPackageVersionSync(launcher.path) : null);
  return { state: "ok", version, source: launcher.source };
};

/** Exact detection for `omr setup` / `omr update`: actually runs `rea --version` (blocking, ~1 s). */
export const detectReaExact = (env: NodeJS.ProcessEnv = process.env): ReaStatus => {
  const launcher = resolveReaLauncher(env);
  if (!launcher) return { state: "missing" };
  if (launcher.source === "path") {
    const version = readReaPackageVersionSync(launcher.path) ?? readReaVersion(launcher.path, env);
    return version === undefined ? { state: "missing" } : { state: "ok", version, source: "path" };
  }
  const version = readReaPackageVersionSync(launcher.path) ?? readReaVersion(launcher.path, env) ?? null;
  return { state: "ok", version, source: launcher.source };
};

// ── update cache ──────────────────────────────────────────────────────────────

interface CachedReaBinary {
  path: string;
  mtimeMs: number;
  version: string;
}

interface UpdateCache {
  checkedAt: number;
  latest: Partial<Record<typeof OMR_PACKAGE | typeof REA_PACKAGE, string>>;
  /** Installed REA version for the active launcher, valid while `path` still has this `mtimeMs`. */
  rea?: CachedReaBinary;
  /** Installed PATH REA version when a checkout or env override shadows PATH. */
  pathRea?: CachedReaBinary;
}

const cachePath = (env: NodeJS.ProcessEnv = process.env): string =>
  reaConfigPath(env, ["omr-update.json"]);

const isValidCachedRea = (rea: unknown): rea is CachedReaBinary => {
  const r = rea as Partial<CachedReaBinary> | undefined;
  return Boolean(r && typeof r.path === "string" && typeof r.mtimeMs === "number" && typeof r.version === "string");
};

const parseCache = (text: string): UpdateCache | null => {
  try {
    const raw = JSON.parse(text) as Partial<UpdateCache>;
    if (typeof raw.checkedAt !== "number" || typeof raw.latest !== "object" || raw.latest === null) return null;
    return {
      checkedAt: raw.checkedAt,
      latest: raw.latest,
      ...(isValidCachedRea(raw.rea) ? { rea: raw.rea } : {}),
      ...(isValidCachedRea(raw.pathRea) ? { pathRea: raw.pathRea } : {}),
    };
  } catch {
    return null;
  }
};

const readCache = (env: NodeJS.ProcessEnv): Promise<UpdateCache | null> =>
  readFile(cachePath(env), "utf8").then(parseCache, () => null);

let cacheWriteSequence = 0;
const writeCache = async (env: NodeJS.ProcessEnv, cache: UpdateCache): Promise<void> => {
  try {
    const path = cachePath(env);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temp = `${path}.${process.pid}.${cacheWriteSequence++}.tmp`;
    await writeFile(temp, `${JSON.stringify(cache)}\n`, { mode: 0o600 });
    await replaceFile(temp, path);
  } catch {
    // The cache is an optimization; a read-only config dir must never break startup.
  }
};

/** npm's own `npm_config_registry` override (mirrors, private registries), else the public registry. */
const registryBase = (env: NodeJS.ProcessEnv): string => {
  const configured = env["npm_config_registry"]?.trim();
  if (!configured) return DEFAULT_REGISTRY;
  try {
    const url = new URL(configured);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href.replace(/\/+$/, "") : DEFAULT_REGISTRY;
  } catch {
    return DEFAULT_REGISTRY;
  }
};

const readStoredOfflineConfig = (env: NodeJS.ProcessEnv): Record<string, unknown> | null => {
  try {
    const parsed: unknown = JSON.parse(readFileSync(reaConfigPath(env, ["omr-model.json"]), "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
};

const isSetupOffline = (env: NodeJS.ProcessEnv): boolean =>
  isOfflineMode(env, readStoredOfflineConfig(env));

const fetchLatest = async (env: NodeJS.ProcessEnv, name: string): Promise<string | null> => {
  if (isSetupOffline(env)) return null;
  try {
    const response = await fetch(`${registryBase(env)}/${name}/latest`, {
      signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS),
      headers: { accept: "application/json" },
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { version?: unknown };
    return typeof body.version === "string" && parseVersion(body.version) ? body.version : null;
  } catch {
    return null;
  }
};

const refreshCache = async (
  env: NodeJS.ProcessEnv,
  previous: UpdateCache | null = null,
  refreshRegistry = true,
  reaProbe?: { path: string; mtimeMs: number },
  pathProbe?: { path: string; mtimeMs: number },
  preservePathRea?: CachedReaBinary,
): Promise<UpdateCache> => {
  const [[omr, rea], installed, pathInstalled] = await Promise.all([
    refreshRegistry ? Promise.all([fetchLatest(env, OMR_PACKAGE), fetchLatest(env, REA_PACKAGE)]) : [null, null],
    reaProbe ? readReaVersionAsync(reaProbe.path, env) : null,
    pathProbe ? readReaVersionAsync(pathProbe.path, env) : null,
  ]);
  const latest: UpdateCache["latest"] = { ...previous?.latest };
  if (omr) latest[OMR_PACKAGE] = omr;
  if (rea) latest[REA_PACKAGE] = rea;
  const installedRea = reaProbe && installed ? { ...reaProbe, version: installed } : previous?.rea;
  const installedPathRea = pathProbe && pathInstalled
    ? { ...pathProbe, version: pathInstalled }
    : (preservePathRea ?? previous?.pathRea);
  const cache: UpdateCache = {
    checkedAt: refreshRegistry ? Date.now() : previous?.checkedAt ?? 0,
    latest,
    ...(installedRea ? { rea: installedRea } : {}),
    ...(installedPathRea ? { pathRea: installedPathRea } : {}),
  };
  await writeCache(env, cache);
  return cache;
};

const mtimeOf = (path: string): number | null => {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
};

const cachedReaVersion = (env: NodeJS.ProcessEnv, path: string): string | null => {
  try {
    const parsed = parseCache(readFileSync(cachePath(env), "utf8"));
    const mtimeMs = mtimeOf(path);
    if (mtimeMs === null) return null;
    if (parsed?.rea && parsed.rea.path === path && parsed.rea.mtimeMs === mtimeMs) return parsed.rea.version;
    if (parsed?.pathRea && parsed.pathRea.path === path && parsed.pathRea.mtimeMs === mtimeMs) return parsed.pathRea.version;
    return null;
  } catch {
    return null;
  }
};

const isNewer = (latest: string | undefined, installed: string | null): boolean => {
  const a = latest ? parseVersion(latest) : null;
  const b = installed ? parseVersion(installed) : null;
  return a !== null && b !== null && compareVersions(a, b) > 0;
};

/** One outdated package: what is installed and what the registry offers. */
export interface OutdatedPackage {
  readonly name: "omr" | "rea";
  readonly installed: string;
  readonly latest: string;
  readonly major?: boolean | undefined;
  readonly releaseUrl?: string | undefined;
  readonly source?: ReaLauncherSource | undefined;
  readonly location?: string | undefined;
  readonly shadowedPathVersion?: string | undefined;
  readonly checkout?: boolean | undefined;
}

/** Packages with a newer registry release; shown as a boxed notice in the TUI and one line elsewhere. */
export interface UpdateInfo {
  readonly packages: readonly OutdatedPackage[];
}

const pendingRefreshes = new Map<string, Promise<UpdateCache>>();

const english = async (): Promise<I18n> => (await import("./i18n/index.js")).englishI18n();

const reaLocation = (launcher: ReaLauncher): string =>
  launcher.source === "checkout" ? reaCheckoutRoot(launcher.path) : launcher.path;

interface ActiveReaState {
  readonly launcher: ReaLauncher;
  readonly version: string | null;
  readonly shadowedPathVersion: string | null;
}

const outdatedPackages = (
  cache: UpdateCache | null,
  activeRea: ActiveReaState | null,
  omrCheckout = isOmrCheckout(),
): UpdateInfo | null => {
  const packages: OutdatedPackage[] = [];
  const omr = cache?.latest[OMR_PACKAGE];
  if (omr && isNewer(omr, VERSION)) {
    packages.push({
      name: "omr",
      installed: VERSION,
      latest: omr,
      major: isMajorUpgrade(VERSION, omr),
      ...(omrCheckout ? { checkout: true, location: omrPackageRoot() } : {}),
    });
  }
  if (activeRea?.version) {
    const { launcher, version } = activeRea;
    const latestRea = cache?.latest[REA_PACKAGE];
    const shadow = launcher.source !== "path" && activeRea.shadowedPathVersion && isNewer(activeRea.shadowedPathVersion, version)
      ? activeRea.shadowedPathVersion
      : undefined;
    const registryNewer = Boolean(latestRea && isNewer(latestRea, version));
    const targetLatest = registryNewer ? latestRea! : shadow;
    if (targetLatest) {
      packages.push({
        name: "rea",
        installed: version,
        latest: targetLatest,
        major: isMajorUpgrade(version, targetLatest),
        releaseUrl: reaReleaseUrl(targetLatest),
        source: launcher.source,
        ...(launcher.source !== "path" ? { location: reaLocation(launcher) } : {}),
        ...(shadow ? { shadowedPathVersion: shadow } : {}),
      });
    }
  }
  return packages.length > 0 ? { packages } : null;
};

const sameUpdate = (a: UpdateInfo | null, b: UpdateInfo | null): boolean =>
  JSON.stringify(a?.packages ?? []) === JSON.stringify(b?.packages ?? []);

export const updateNoticeText = (info: UpdateInfo, t: I18n["t"]): string => {
  const packages = info.packages.map((pkg) => {
    const tags: string[] = [];
    if (pkg.name === "rea" && (pkg.source === "checkout" || pkg.source === "env")) {
      const origin = t(reaSourceKey(pkg.source));
      tags.push(pkg.shadowedPathVersion ? `${origin}; PATH ${pkg.shadowedPathVersion}` : origin);
    }
    if (pkg.major ?? isMajorUpgrade(pkg.installed, pkg.latest)) {
      tags.push(t("update.majorShort"));
    }
    const suffix = tags.length > 0 ? ` (${tags.join(", ")})` : "";
    return `${pkg.name} ${pkg.installed} → ${pkg.latest}${suffix}`;
  }).join(", ");

  const hasOmr = info.packages.some((pkg) => pkg.name === "omr");
  const hasNpmUpdatable = info.packages.some((pkg) =>
    (pkg.name === "omr" && !pkg.checkout) || (pkg.name === "rea" && (!pkg.source || pkg.source === "path")));
  const reaPkg = info.packages.find((pkg) => pkg.name === "rea");
  const reaUrl = reaPkg ? (reaPkg.releaseUrl ?? reaReleaseUrl(reaPkg.latest)) : null;

  if (hasNpmUpdatable) {
    if (hasOmr) {
      const base = t("setup.updateAvailable", { packages });
      return reaUrl ? `${base} · ${reaUrl}` : base;
    }
    return t("setup.updateAvailableRea", { packages, url: reaUrl ?? "" });
  }

  let action: string;
  if (reaPkg?.source === "checkout" && reaPkg.location) {
    action = checkoutUpdateCommand(reaPkg.location, "npm ci");
  } else if (reaPkg?.source === "env") {
    action = t("update.envAction");
  } else {
    const omrPkg = info.packages.find((pkg) => pkg.name === "omr");
    action = omrPkg?.location ? checkoutUpdateCommand(omrPkg.location, "npm install") : "git pull && npm install && npm run build";
  }
  const base = t("setup.updateAvailableManual", { packages, action });
  return reaUrl ? `${base} · ${reaUrl}` : base;
};

const matchCachedBinary = (
  cache: UpdateCache | null,
  path: string | undefined,
  mtimeMs: number | null,
): string | null => {
  if (!cache || !path || mtimeMs === null) return null;
  if (cache.rea && cache.rea.path === path && cache.rea.mtimeMs === mtimeMs) return cache.rea.version;
  if (cache.pathRea && cache.pathRea.path === path && cache.pathRea.mtimeMs === mtimeMs) return cache.pathRea.version;
  return null;
};

/**
 * Starts an update check without waiting on the network. `cached` is what the last check
 * recorded; `refreshed` settles with the result of this launch's registry check (or the cached
 * result again when the min-interval guard skipped it). Neither ever rejects.
 * Opt out with `OMR_NO_UPDATE_CHECK=1`; CI never checks.
 */
const startUpdateCheck = async (
  env: NodeJS.ProcessEnv,
): Promise<{ cached: UpdateInfo | null; refreshed: Promise<UpdateInfo | null> } | null> => {
  if (env["OMR_NO_UPDATE_CHECK"] === "1" || env["CI"] || isSetupOffline(env)) return null;
  const cache = await readCache(env);
  // A future timestamp (clock moved back) counts as stale, so it cannot suppress checks.
  const age = cache ? Date.now() - cache.checkedAt : Number.POSITIVE_INFINITY;
  const needsRegistry = age < 0 || age >= MIN_CHECK_INTERVAL_MS;
  const launcher = resolveReaLauncher(env);
  const path = launcher?.path;
  const [mtimeMs, activePkgVersion] = path
    ? await Promise.all([stat(path).then((info) => info.mtimeMs, () => null), readReaPackageVersion(path)])
    : [null, null];

  const pathCandidate = launcher && launcher.source !== "path" ? findOnPath("rea", env) : undefined;
  const distinctPath = pathCandidate && launcher && !sameBinaryPath(pathCandidate, launcher.path)
    ? pathCandidate
    : undefined;
  const [pathMtimeMs, pathPkgVersion] = distinctPath
    ? await Promise.all([stat(distinctPath).then((info) => info.mtimeMs, () => null), readReaPackageVersion(distinctPath)])
    : [null, null];

  const activeState = (next: UpdateCache | null): ActiveReaState | null => {
    if (!launcher) return null;
    const version = activePkgVersion ?? matchCachedBinary(next, path, mtimeMs);
    const shadowedPathVersion = distinctPath
      ? (pathPkgVersion ?? matchCachedBinary(next, distinctPath, pathMtimeMs))
      : null;
    return { launcher, version, shadowedPathVersion };
  };

  const omrCheckout = isOmrCheckout();
  const cached = outdatedPackages(cache, activeState(cache), omrCheckout);
  const reaProbe = path && mtimeMs !== null && !activePkgVersion && !matchCachedBinary(cache, path, mtimeMs)
    ? { path, mtimeMs }
    : undefined;
  const pathProbe = distinctPath && pathMtimeMs !== null && !pathPkgVersion && !matchCachedBinary(cache, distinctPath, pathMtimeMs)
    ? { path: distinctPath, mtimeMs: pathMtimeMs }
    : undefined;
  const preservePathRea = !pathProbe && distinctPath && cache?.rea && cache.rea.path === distinctPath && pathMtimeMs !== null && cache.rea.mtimeMs === pathMtimeMs
    ? cache.rea
    : undefined;

  const key = cachePath(env);
  let refresh = pendingRefreshes.get(key);
  if (!refresh && (needsRegistry || reaProbe || pathProbe)) {
    refresh = refreshCache(env, cache, needsRegistry, reaProbe, pathProbe, preservePathRea);
    pendingRefreshes.set(key, refresh);
    void refresh.finally(() => pendingRefreshes.delete(key)).catch(() => {});
  }
  const refreshed = refresh
    ? refresh.then((next) => outdatedPackages(next, activeState(next), omrCheckout), () => cached)
    : Promise.resolve(cached);
  return { cached, refreshed };
};

/**
 * Records the authoritative REA version learned from the MCP `initialize` handshake and returns
 * any update/shadow notice that becomes determinable with that version.
 */
export const recordConnectedReaVersion = async (
  env: NodeJS.ProcessEnv,
  launcher: ReaLauncher | undefined,
  serverVersion: string | null | undefined,
): Promise<UpdateInfo | null> => {
  if (!launcher || !serverVersion) return null;
  if (env["OMR_NO_UPDATE_CHECK"] === "1" || env["CI"] || isSetupOffline(env)) return null;
  const parsed = parseVersion(serverVersion);
  if (!parsed) return null;
  const version = parsed.join(".");
  const [cache, mtimeMs] = await Promise.all([
    readCache(env),
    stat(launcher.path).then((info) => info.mtimeMs, () => null),
  ]);
  let nextCache = cache;
  if (mtimeMs !== null) {
    const unchanged = cache?.rea?.path === launcher.path && cache.rea.mtimeMs === mtimeMs && cache.rea.version === version;
    if (!unchanged) {
      const preservePathRea = cache?.rea && cache.rea.path !== launcher.path && launcher.source !== "path"
        ? cache.rea
        : undefined;
      nextCache = {
        checkedAt: cache?.checkedAt ?? 0,
        latest: { ...cache?.latest },
        rea: { path: launcher.path, mtimeMs, version },
        ...(cache?.pathRea ? { pathRea: cache.pathRea } : preservePathRea ? { pathRea: preservePathRea } : {}),
      };
      await writeCache(env, nextCache);
    }
  }
  let shadowedPathVersion: string | null = null;
  if (launcher.source !== "path") {
    const pathCandidate = findOnPath("rea", env);
    if (pathCandidate && !sameBinaryPath(pathCandidate, launcher.path)) {
      const [pathMtimeMs, pathPkgVersion] = await Promise.all([
        stat(pathCandidate).then((info) => info.mtimeMs, () => null),
        readReaPackageVersion(pathCandidate),
      ]);
      shadowedPathVersion = pathPkgVersion ?? matchCachedBinary(nextCache, pathCandidate, pathMtimeMs);
    }
  }
  return outdatedPackages(nextCache, { launcher, version, shadowedPathVersion });
};

/**
 * Live update notices for the TUI: reports the cached result at once (when it already shows a newer
 * release), then reports again as soon as this launch's background registry check finds a newer
 * or different release, in the same session.
 */
export const watchUpdates = async (
  env: NodeJS.ProcessEnv,
  onUpdate: (info: UpdateInfo) => void,
): Promise<void> => {
  const check = await startUpdateCheck(env);
  if (!check) return;
  if (check.cached) onUpdate(check.cached);
  const fresh = await check.refreshed;
  if (fresh && !sameUpdate(fresh, check.cached)) onUpdate(fresh);
};

/** One-line notice from the cached result; the registry refresh continues in the background. */
const updateNoticeMessage = async (env: NodeJS.ProcessEnv): Promise<LocalizedMessage | null> => {
  const cached = (await startUpdateCheck(env))?.cached;
  return cached ? (t) => updateNoticeText(cached, t) : null;
};

export const updateNotice = async (env: NodeJS.ProcessEnv = process.env, language?: I18n): Promise<string | null> => {
  const message = await updateNoticeMessage(env);
  return message ? message((language ?? await english()).t) : null;
};

/**
 * Startup notices. With `onUpdate` (the TUI) update notices are live; without it (plain CLI output)
 * only the cached result is printed, so a one-shot command never waits for the registry.
 */
export const announceRelease = async (
  env: NodeJS.ProcessEnv,
  display: (message: LocalizedMessage) => void,
  onUpdate?: (info: UpdateInfo) => void,
): Promise<void> => {
  await Promise.all([
    onUpdate
      ? watchUpdates(env, onUpdate)
      : updateNoticeMessage(env).then((notice) => { if (notice) display(notice); }),
    import("./changelog.js").then(({ whatsNewMessage }) => whatsNewMessage(env)).then((notes) => { if (notes) display(notes); }),
  ]);
};

// ── install / update ──────────────────────────────────────────────────────────

const runInstall = (invocation: Invocation | null | undefined, env: NodeJS.ProcessEnv): Promise<number> =>
  new Promise((resolve) => {
    if (!invocation) { resolve(127); return; }
    const child = spawn(invocation.command, invocation.args, { env, stdio: "inherit" });
    child.once("error", () => resolve(127));
    child.once("close", (code) => resolve(code ?? 1));
  });

const npmInstallGlobal = (spec: string, env: NodeJS.ProcessEnv = process.env): Promise<number> =>
  runInstall(npmInvocation(["install", "--global", spec], env), env);

// ── install provenance ────────────────────────────────────────────────────────

export type InstallManager = "npm" | "bun" | "pnpm" | "yarn" | "checkout" | "npx";

export interface InstallProvenance {
  readonly manager: InstallManager;
  readonly root: string;
  /** Human-readable manual update command (checkout only). */
  readonly command: string | null;
  /** Base install invocation without the package spec; null when the manager is not on PATH. */
  readonly invocation: Invocation | null;
  /** True when omr must not run an install itself (local checkout or an ephemeral npx cache). */
  readonly manual: boolean;
  readonly reason?: string;
}

const forwardSlashes = (path: string): string => path.replace(/\\/g, "/");

const underPrefix = (root: string, prefix: string | undefined): boolean => {
  const dir = prefix?.trim();
  if (!dir) return false;
  const base = forwardSlashes(dir).replace(/\/+$/, "").toLowerCase();
  return forwardSlashes(root).toLowerCase().startsWith(`${base}/`);
};

export const buildPackageUpdateInvocation = (
  manager: InstallManager,
  spec: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  lookup: typeof findOnPath = findOnPath,
): Invocation | null => {
  const external = (name: string, args: readonly string[]): Invocation | null => {
    const found = lookup(name, env, platform);
    return found ? { command: found, args: [...args] } : null;
  };
  switch (manager) {
    case "npm": return npmInvocation(["install", "--global", spec], env, platform, process.execPath, existsSync, lookup) ?? null;
    case "bun": return external("bun", ["add", "-g", spec]);
    case "pnpm": return external("pnpm", ["add", "-g", spec]);
    case "yarn": return external("yarn", ["global", "add", spec]);
    default: return null;
  }
};

export const updateCommandText = (manager: InstallManager, spec: string): string => {
  switch (manager) {
    case "bun": return `bun add -g ${spec}`;
    case "pnpm": return `pnpm add -g ${spec}`;
    case "yarn": return `yarn global add ${spec}`;
    case "npx": return `npx ${spec}`;
    default: return `npm install --global ${spec}`;
  }
};

const baseInvocation = (
  manager: InstallManager,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  lookup: typeof findOnPath,
): Invocation | null => {
  const full = buildPackageUpdateInvocation(manager, "", env, platform, lookup);
  return full ? { command: full.command, args: full.args.slice(0, -1) } : null;
};

/** Which package manager put this package here. An empty root means unknown, which updates through npm. */
export const detectInstallManager = (
  pkgRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  lookup: typeof findOnPath = findOnPath,
): InstallProvenance => {
  const root = pkgRoot;
  const normalized = forwardSlashes(root);
  const result = (manager: InstallManager, extra: Partial<InstallProvenance> = {}): InstallProvenance => ({
    manager,
    root,
    command: null,
    invocation: manager === "checkout" || manager === "npx" ? null : baseInvocation(manager, env, platform, lookup),
    manual: manager === "checkout" || manager === "npx",
    ...extra,
  });
  if (!root) return result("npm");
  if (!/(?:^|\/)node_modules(?:\/|$)/i.test(normalized) && existsSync(join(root, ".git"))) {
    return result("checkout", { command: checkoutUpdateCommand(root, "npm install"), reason: "local git checkout" });
  }
  if (/(?:^|\/)_npx(?:\/|$)/i.test(normalized)) return result("npx", { reason: "ephemeral npx cache" });
  if (/(?:^|\/)\.bun\/install\/global(?:\/|$)/i.test(normalized) || underPrefix(root, env["BUN_INSTALL"] ? `${env["BUN_INSTALL"]}/install/global` : undefined)) return result("bun");
  if (/(?:^|\/)pnpm\/global(?:\/|$)|(?:^|\/)\.local\/share\/pnpm(?:\/|$)/i.test(normalized) || underPrefix(root, env["PNPM_HOME"])) return result("pnpm");
  if (/(?:^|\/)(?:\.config\/yarn|\.yarn|yarn)\/global(?:\/|$)/i.test(normalized)) return result("yarn");
  return result("npm");
};

/** Package root of the installed REA, when the launcher resolves to a real `scripts/rea.mjs` package. */
const reaInstallRoot = (launcher: ReaLauncher): string | null => {
  const pkgJson = reaPackageJsonPath(realpathSafeSync(reaEntryPath(launcher.path)));
  return pkgJson ? dirname(pkgJson) : null;
};

const nodeVersion = (): Version => parseVersion(process.version) ?? [0, 0, 0];

const confirm = async (question: string): Promise<boolean> => {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question(question)).trim().toLocaleLowerCase("tr");
    return answer === "" || answer === "y" || answer === "yes" || answer === "e" || answer === "evet";
  } finally {
    rl.close();
  }
};

const printBox = (lines: readonly string[]): void => {
  const width = Math.max(...lines.map(visibleWidth));
  const bar = "─".repeat(width + 2);
  process.stdout.write(`┌${bar}┐\n${lines.map((line) => `│ ${padEndAnsi(line, width)} │`).join("\n")}\n└${bar}┘\n`);
};

/**
 * Makes sure REA is available before omr starts. Returns an exit code to stop
 * with, or `null` to continue. Prompts only on an interactive terminal.
 */
export const ensureRea = async (env: NodeJS.ProcessEnv = process.env, language = english): Promise<number | null> => {
  if (env["OMR_SKIP_SETUP"] === "1") return null;
  if (resolveReaLauncher(env) || resolveReaLauncher(resolveReaEnv(env).env)) return null;
  const { t } = await language();
  const error = (message: string): void => { process.stderr.write(`${t("common.error", { message })}\n`); };
  if (isSetupOffline(env)) {
    error(t("setup.offlineMissingRea", { package: REA_PACKAGE }));
    return 1;
  }

  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (!interactive) {
    error(t("setup.missing", { package: REA_PACKAGE }));
    return 1;
  }
  if (!nodeSatisfiesRea(nodeVersion())) {
    error(`${t("setup.node", { requirement: NODE_REQUIREMENT, version: process.version })} ${t("setup.upgradeNode")}`);
    return 1;
  }
  printBox(t("setup.banner", { package: REA_PACKAGE }).split("\n"));
  if (!(await confirm(t("setup.confirm")))) {
    process.stdout.write(`${t("setup.skipped")}\n`);
    return 1;
  }
  const code = await npmInstallGlobal(REA_PACKAGE, env);
  if (code !== 0 || detectRea(env).state !== "ok") {
    error(`${t("setup.installFailed", { code })}\n${t("setup.permission")}`);
    return 1;
  }
  process.stdout.write(`${t("setup.installed")}\n\n`);
  return null;
};

/** `omr setup`: verify the environment and install REA if needed. */
export const runSetup = async (env: NodeJS.ProcessEnv = process.env, language?: I18n): Promise<number> => {
  const i18n = language ?? await english();
  const { t } = i18n;
  process.stdout.write(`omr ${VERSION} · node ${process.version}\n`);
  if (!nodeSatisfiesRea(nodeVersion())) {
    const message = t("setup.node", { requirement: NODE_REQUIREMENT, version: process.version });
    process.stderr.write(`${t("common.error", { message })}\n`);
    return 1;
  }
  const stop = await ensureRea(env, async () => i18n);
  if (stop !== null) return stop;
  const rea = detectReaExact(env);
  const sources = { env: "setup.sourceEnv", checkout: "setup.sourceCheckout", path: "setup.sourcePath" } as const;
  const where = rea.state === "ok" ? `${t(sources[rea.source])}${rea.version ? ` ${rea.version}` : ""}` : t("setup.sourceMissing");
  process.stdout.write(`REA: ${where}\n`);
  return 0;
};

const higherVersion = (a: string | null | undefined, b: string | null | undefined): string | null => {
  const va = a ? parseVersion(a) : null;
  const vb = b ? parseVersion(b) : null;
  if (!va && !vb) return null;
  if (!va) return b ?? null;
  if (!vb) return a ?? null;
  return compareVersions(va, vb) >= 0 ? a! : b!;
};

interface UpdateTarget {
  readonly name: "omr" | "rea";
  readonly spec: string;
  readonly from: string;
  readonly install: InstallProvenance;
}

/** `omr update`: bring omr and REA to the latest release with the package manager that installed each one. */
export const runUpdate = async (
  env: NodeJS.ProcessEnv = process.env,
  language?: I18n,
  options: { readonly omrRoot?: string; readonly checkOnly?: boolean } = {},
): Promise<number> => {
  const i18n = language ?? await english();
  const { t } = i18n;
  if (isSetupOffline(env)) {
    process.stderr.write(`${t("common.error", { message: t("setup.offlineUpdate") })}\n`);
    return 1;
  }
  const omrRoot = options.omrRoot ?? omrPackageRoot();
  const omrInstall = detectInstallManager(omrRoot, env);
  const cache = await refreshCache(env, await readCache(env));
  const rea = detectReaExact(env);
  const launcher = resolveReaLauncher(env);
  const targets: UpdateTarget[] = [];
  const manualNotes: string[] = [];
  const checkLines: string[] = [];

  const latestOmr = cache.latest[OMR_PACKAGE];
  const omrSpec = `${OMR_PACKAGE}@latest`;
  if (isNewer(latestOmr, VERSION)) {
    if (omrInstall.manager === "checkout") {
      manualNotes.push(t("setup.updateCheckoutOmr", { from: VERSION, to: latestOmr!, root: shellDirArg(omrRoot) }));
    } else if (omrInstall.manager === "npx") {
      manualNotes.push(t("setup.updateNpx", { package: "omr", command: updateCommandText("npx", omrSpec) }));
    } else {
      targets.push({ name: "omr", spec: omrSpec, from: VERSION, install: omrInstall });
      checkLines.push(t("setup.checkAvailable", { package: "omr", from: VERSION, to: latestOmr!, manager: omrInstall.manager, command: updateCommandText(omrInstall.manager, omrSpec) }));
    }
  } else if (latestOmr) {
    checkLines.push(t("setup.checkUpToDate", { package: "omr", version: VERSION, manager: omrInstall.manager }));
  }

  const latestRea = cache.latest[REA_PACKAGE];
  const reaSpec = `${REA_PACKAGE}@latest`;
  if (rea.state === "ok" && rea.source === "path" && isNewer(latestRea, rea.version)) {
    const reaRoot = launcher ? reaInstallRoot(launcher) : null;
    const reaInstall = detectInstallManager(reaRoot ?? "", env);
    if (reaInstall.manager === "npx") {
      manualNotes.push(t("setup.updateNpx", { package: "rea", command: updateCommandText("npx", reaSpec) }));
    } else if (reaInstall.manager === "checkout") {
      manualNotes.push(
        t("setup.updateCheckoutRea", {
          from: rea.version ?? "?",
          to: latestRea!,
          location: shellDirArg(reaRoot ?? ""),
          shadow: "",
          url: reaReleaseUrl(latestRea!),
        }),
      );
    } else {
      targets.push({ name: "rea", spec: reaSpec, from: rea.version ?? "?", install: reaInstall });
      checkLines.push(t("setup.checkAvailable", { package: "rea", from: rea.version ?? "?", to: latestRea!, manager: reaInstall.manager, command: updateCommandText(reaInstall.manager, reaSpec) }));
    }
  } else if (rea.state === "ok" && (rea.source === "checkout" || rea.source === "env") && launcher) {
    const pathCandidate = findOnPath("rea", env);
    const pathVersion = pathCandidate && !sameBinaryPath(pathCandidate, launcher.path)
      ? (readReaPackageVersionSync(pathCandidate) ?? readReaVersion(pathCandidate, env) ?? null)
      : null;
    const bestAvailable = higherVersion(latestRea, pathVersion);
    const hasUpdate = rea.version ? isNewer(bestAvailable ?? undefined, rea.version) : Boolean(pathVersion);
    if (hasUpdate && bestAvailable) {
      const location = reaLocation(launcher);
      const shadow = pathVersion && (!rea.version || isNewer(pathVersion, rea.version))
        ? t("setup.updateShadowPath", { version: pathVersion })
        : "";
      const key = rea.source === "checkout" ? "setup.updateCheckoutRea" : "setup.updateEnvRea";
      manualNotes.push(t(key, {
        from: rea.version ?? "?",
        to: bestAvailable,
        location: rea.source === "checkout" ? shellDirArg(location) : location,
        shadow,
        url: reaReleaseUrl(bestAvailable),
      }));
    } else if (rea.version && latestRea) {
      checkLines.push(
        t("setup.checkUpToDate", {
          package: "rea",
          version: rea.version,
          manager: rea.source === "checkout" ? "checkout" : "npm",
        }),
      );
    }
  } else if (rea.state === "ok" && rea.version && latestRea) {
    checkLines.push(t("setup.checkUpToDate", { package: "rea", version: rea.version, manager: launcher && reaInstallRoot(launcher) ? detectInstallManager(reaInstallRoot(launcher)!, env).manager : "npm" }));
  }

  if (!cache.latest[OMR_PACKAGE] && !cache.latest[REA_PACKAGE] && manualNotes.length === 0) {
    process.stderr.write(`${t("common.error", { message: t("setup.registryError") })}\n`);
    return 1;
  }
  if (options.checkOnly) {
    for (const line of [...checkLines, ...manualNotes]) process.stdout.write(`${line}\n`);
    if (checkLines.length === 0 && manualNotes.length === 0) {
      process.stdout.write(`${t("setup.upToDate", { packages: `omr ${VERSION}${rea.state === "ok" && rea.version ? ` · rea ${rea.version}` : ""}` })}\n`);
    }
    return 0;
  }
  if (targets.length === 0 && manualNotes.length === 0) {
    const packages = `omr ${VERSION}${rea.state === "ok" && rea.version ? ` · rea ${rea.version}` : ""}`;
    process.stdout.write(`${t("setup.upToDate", { packages })}\n`);
    return 0;
  }
  for (const note of manualNotes) {
    process.stdout.write(`${note}\n`);
  }
  if (targets.length === 0) return 0;

  let failed = false;
  for (const target of targets) {
    const to = (target.name === "omr" ? latestOmr : latestRea) ?? "?";
    const via = target.install.manager;
    process.stdout.write(`${via === "npm"
      ? t("setup.updating", { package: target.name, from: target.from, to })
      : t("setup.updatingVia", { package: target.name, from: target.from, to, manager: via })}\n`);
    const invocation = buildPackageUpdateInvocation(via, target.spec, env);
    if (!invocation && via !== "npm") {
      failed = true;
      process.stderr.write(`${t("common.error", { message: t("setup.updateManagerMissing", { package: target.name, manager: via, command: updateCommandText(via, target.spec) }) })}\n`);
      continue;
    }
    const code = await runInstall(invocation, env);
    if (code !== 0) {
      failed = true;
      const message = t("setup.updateFailed", { package: target.name, code });
      process.stderr.write(`${t("common.error", { message })}\n${t("setup.permission")}\n`);
    } else if (target.name === "omr" && via === "npm") {
      await printInstalledReleaseNotes(env, i18n);
    }
  }
  return failed ? 1 : 0;
};

const printInstalledReleaseNotes = async (env: NodeJS.ProcessEnv, language: I18n): Promise<void> => {
  try {
    const invocation = npmInvocation(["root", "--global"]);
    if (!invocation) return;
    const { stdout } = await promisify(execFile)(invocation.command, invocation.args, { encoding: "utf8" });
    const root = join(stdout.trim(), OMR_PACKAGE);
    const { version } = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as { version: string };
    const { whatsNew } = await import("./changelog.js");
    const notes = await whatsNew(env, version, join(root, "CHANGELOG.md"), language);
    if (notes) process.stdout.write(`${notes}\n`);
  } catch {
    // The next interactive start can still display notes from the installed package.
  }
};
