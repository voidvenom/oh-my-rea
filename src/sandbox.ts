import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, join, posix } from "node:path";
import { promisify } from "node:util";
import type { LocalTool } from "./localTools.js";
import { terminateOwnedProcess } from "./ownedProcess.js";
import { envValue } from "./platform.js";
import { resources } from "./resources.js";
import { asArray, asNumber, asRecord, asString } from "./values.js";

const execFileAsync = promisify(execFile);

export type SandboxBackendId = "bwrap" | "docker" | "podman";
export type SandboxBackendPreference = "auto" | SandboxBackendId;

export interface SandboxBackendProbe {
  readonly id: SandboxBackendId;
  readonly available: boolean;
  readonly version: string | null;
  readonly image: string | null;
  readonly reason: string | null;
  readonly guarantees: readonly string[];
}

export interface SandboxProbeSummary {
  readonly preferred: SandboxBackendPreference;
  readonly active: SandboxBackendProbe | null;
  readonly backends: readonly SandboxBackendProbe[];
  readonly failClosed: boolean;
}

export interface SandboxExecRequest {
  readonly sessionDir: string;
  readonly command?: string | undefined;
  readonly argv?: readonly string[] | undefined;
  readonly runTarget?: boolean | undefined;
  readonly targetPath?: string | null | undefined;
  readonly targetArgs?: readonly string[] | undefined;
  readonly scriptsDir?: string | null | undefined;
  readonly scriptRelPath?: string | null | undefined;
  readonly stdin?: string | undefined;
  readonly timeoutSec?: number | undefined;
  readonly strace?: boolean | undefined;
  readonly backend?: SandboxBackendPreference | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface SandboxDroppedFile {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly status: "created" | "modified";
}

export interface SandboxExecOutcome {
  readonly ok: boolean;
  readonly backend: SandboxBackendId;
  readonly image: string | null;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly durationMs: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly droppedBytes: number;
  readonly workDir: string;
  readonly targetMount: string | null;
  readonly guarantees: {
    readonly network: "none";
    readonly hostHomeVisible: false;
    readonly targetReadOnly: boolean;
    readonly capabilities: "none";
    readonly seccomp: boolean;
    readonly cgroupLimits: boolean;
  };
  readonly workChanges: readonly SandboxDroppedFile[];
}

export type SandboxExecFailure = { readonly ok: false; readonly error: string };

const STREAM_HEAD_BYTES = 32_768;
const STREAM_TAIL_BYTES = 16_384;
const SANDBOX_DEFAULT_TIMEOUT_SEC = 15;
const SANDBOX_MAX_TIMEOUT_SEC = 60;
const PROBE_TIMEOUT_MS = 5_000;
const MAX_WORK_SNAPSHOT_FILES = 256;
const MAX_WORK_HASH_BYTES = 16 * 1024 * 1024;

const IMAGE_PRIORITY_PREFIXES = [
  "omr-sandbox:",
  "debian:",
  "ubuntu:",
  "python:",
  "alpine:",
  "node:",
] as const;

class BoundedCapture {
  private readonly head: Buffer[] = [];
  private headBytes = 0;
  private tail = Buffer.alloc(0);
  dropped = 0;

  push(chunk: Buffer): void {
    let rest = chunk;
    if (this.headBytes < STREAM_HEAD_BYTES) {
      const take = Math.min(STREAM_HEAD_BYTES - this.headBytes, rest.length);
      this.head.push(rest.subarray(0, take));
      this.headBytes += take;
      rest = rest.subarray(take);
    }
    if (rest.length === 0) return;
    const merged = Buffer.concat([this.tail, rest]);
    if (merged.length > STREAM_TAIL_BYTES) {
      this.dropped += merged.length - STREAM_TAIL_BYTES;
      this.tail = merged.subarray(merged.length - STREAM_TAIL_BYTES);
    } else {
      this.tail = merged;
    }
  }

  text(): string {
    const head = Buffer.concat(this.head).toString("utf8");
    const tail = this.tail.toString("utf8");
    return this.dropped > 0
      ? `${head}\n… [omr dropped ${this.dropped} bytes from the middle of this stream] …\n${tail}`
      : head + tail;
  }
}

export const parseSandboxBackendPreference = (
  raw: string | null | undefined,
): SandboxBackendPreference | null => {
  const clean = (raw ?? "").trim().toLowerCase();
  if (
    clean === "auto" ||
    clean === "bwrap" ||
    clean === "docker" ||
    clean === "podman"
  ) {
    return clean;
  }
  return null;
};

export const safeTargetBasename = (targetPath: string | null | undefined): string => {
  if (!targetPath) return "target.bin";
  const base = basename(targetPath).trim();
  if (/^[A-Za-z0-9._-]+$/.test(base) && base !== "." && base !== "..") {
    return base;
  }
  return "target.bin";
};

export const buildBwrapInvocation = (opts: {
  readonly workDir: string;
  readonly scriptsDir?: string | null | undefined;
  readonly targetPath?: string | null | undefined;
  readonly targetBasename?: string | null | undefined;
  readonly innerArgv: readonly string[];
  readonly extraNodeBinary?: string | null | undefined;
}): string[] => {
  const extraNode = opts.extraNodeBinary?.trim() || null;
  const pathEnv = extraNode
    ? "/opt/omr/bin:/usr/local/bin:/usr/bin:/bin"
    : "/usr/local/bin:/usr/bin:/bin";
  const targetName = opts.targetPath
    ? (opts.targetBasename || safeTargetBasename(opts.targetPath))
    : null;

  const args: string[] = [
    "--unshare-all",
    "--die-with-parent",
    "--new-session",
    "--cap-drop",
    "ALL",
    "--clearenv",
    "--setenv",
    "PATH",
    pathEnv,
    "--setenv",
    "HOME",
    "/home/sandbox",
    "--setenv",
    "TMPDIR",
    "/tmp",
    "--setenv",
    "LANG",
    "C.UTF-8",
    "--setenv",
    "TERM",
    "dumb",
    "--setenv",
    "PYTHONDONTWRITEBYTECODE",
    "1",
    "--setenv",
    "PYTHONIOENCODING",
    "utf-8",
    "--setenv",
    "OMR_SANDBOX",
    "1",
    "--setenv",
    "OMR_SANDBOX_BACKEND",
    "bwrap",
    "--setenv",
    "OMR_SANDBOX_WORK",
    "/work",
  ];
  if (opts.scriptsDir) {
    args.push("--setenv", "OMR_SESSION_SCRIPTS", "/scripts");
  }
  if (targetName) {
    args.push("--setenv", "OMR_TARGET", `/target/${targetName}`);
  }
  args.push(
    "--tmpfs",
    "/",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
    "--dir",
    "/home/sandbox",
    "--dir",
    "/work",
    "--ro-bind",
    "/usr",
    "/usr",
    "--ro-bind-try",
    "/bin",
    "/bin",
    "--ro-bind-try",
    "/sbin",
    "/sbin",
    "--ro-bind-try",
    "/lib",
    "/lib",
    "--ro-bind-try",
    "/lib64",
    "/lib64",
    "--ro-bind-try",
    "/etc/ld.so.cache",
    "/etc/ld.so.cache",
    "--ro-bind-try",
    "/etc/alternatives",
    "/etc/alternatives",
    "--ro-bind-try",
    "/etc/nsswitch.conf",
    "/etc/nsswitch.conf",
  );
  if (extraNode) {
    args.push("--dir", "/opt/omr/bin", "--ro-bind", extraNode, "/opt/omr/bin/node");
  }
  args.push("--bind", opts.workDir, "/work");
  if (opts.scriptsDir) {
    args.push("--dir", "/scripts", "--ro-bind", opts.scriptsDir, "/scripts");
  }
  if (opts.targetPath && targetName) {
    args.push("--dir", "/target", "--ro-bind", opts.targetPath, `/target/${targetName}`);
  }
  const inner = [...opts.innerArgv];
  if (extraNode && inner[0] === extraNode) {
    inner[0] = "/opt/omr/bin/node";
  }
  args.push("--chdir", "/work", "--", ...inner);
  return args;
};

export const buildContainerInvocation = (opts: {
  readonly cli: "docker" | "podman";
  readonly image: string;
  readonly workDir: string;
  readonly scriptsDir?: string | null | undefined;
  readonly targetPath?: string | null | undefined;
  readonly targetBasename?: string | null | undefined;
  readonly innerArgv: readonly string[];
  readonly uid?: number | null | undefined;
  readonly gid?: number | null | undefined;
}): string[] => {
  const targetName = opts.targetPath
    ? (opts.targetBasename || safeTargetBasename(opts.targetPath))
    : null;
  const userSpec =
    typeof opts.uid === "number" &&
    Number.isInteger(opts.uid) &&
    opts.uid >= 0 &&
    typeof opts.gid === "number" &&
    Number.isInteger(opts.gid) &&
    opts.gid >= 0
      ? `${opts.uid}:${opts.gid}`
      : "65534:65534";

  const args: string[] = [
    "run",
    "--rm",
    "--init",
    "--network=none",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges:true",
    "--read-only",
    "--pids-limit=128",
    "--memory=512m",
    "--cpus=1",
    "--tmpfs",
    "/tmp:rw,nosuid,nodev,size=128m",
    "--tmpfs",
    "/home/sandbox:rw,nosuid,nodev,size=32m",
    "--user",
    userSpec,
    "-e",
    "PATH=/usr/local/bin:/usr/bin:/bin",
    "-e",
    "HOME=/home/sandbox",
    "-e",
    "TMPDIR=/tmp",
    "-e",
    "LANG=C.UTF-8",
    "-e",
    "TERM=dumb",
    "-e",
    "PYTHONDONTWRITEBYTECODE=1",
    "-e",
    "PYTHONIOENCODING=utf-8",
    "-e",
    "OMR_SANDBOX=1",
    "-e",
    `OMR_SANDBOX_BACKEND=${opts.cli}`,
    "-e",
    "OMR_SANDBOX_WORK=/work",
  ];
  if (opts.scriptsDir) {
    args.push("-e", "OMR_SESSION_SCRIPTS=/scripts");
  }
  if (targetName) {
    args.push("-e", `OMR_TARGET=/target/${targetName}`);
  }
  args.push("-v", `${opts.workDir}:/work:rw`);
  if (opts.scriptsDir) {
    args.push("-v", `${opts.scriptsDir}:/scripts:ro`);
  }
  if (opts.targetPath && targetName) {
    args.push("-v", `${opts.targetPath}:/target/${targetName}:ro`);
  }
  args.push("-w", "/work", opts.image, ...opts.innerArgv);
  return args;
};

const probeCache = new Map<string, Promise<SandboxProbeSummary>>();

export const resetSandboxProbeCache = (): void => {
  probeCache.clear();
};

const isSandboxDisabled = (env: NodeJS.ProcessEnv): boolean =>
  /^(?:1|true|yes|on)$/i.test((envValue(env, "OMR_SANDBOX_DISABLE") ?? "").trim());

const cliSpawnEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  const out: NodeJS.ProcessEnv = {
    PATH:
      envValue(env, "PATH") ??
      (process.platform === "win32" ? "" : "/usr/local/bin:/usr/bin:/bin"),
    LANG: envValue(env, "LANG") ?? "C.UTF-8",
  };
  for (const key of ["HOME", "XDG_RUNTIME_DIR", "DOCKER_HOST", "DOCKER_CONTEXT", "CONTAINER_HOST"]) {
    const v = envValue(env, key);
    if (v) out[key] = v;
  }
  return out;
};

const pickLocalImage = (tags: readonly string[]): string | null => {
  const clean = tags
    .map((t) => t.trim())
    .filter((t) => t && !t.includes("<none>"));
  for (const prefix of IMAGE_PRIORITY_PREFIXES) {
    const match = clean.find((tag) => tag.startsWith(prefix));
    if (match) return match;
  }
  return null;
};

const probeBwrap = async (env: NodeJS.ProcessEnv): Promise<SandboxBackendProbe> => {
  const baseGuarantees = [
    "user/pid/net/ipc/uts namespaces isolated",
    "network=none (no outbound or loopback socket to host)",
    "capabilities=ALL dropped",
    "clearenv (zero host credentials)",
    "read-only /usr & target; ephemeral /tmp + /work",
  ];
  if (process.platform !== "linux") {
    return {
      id: "bwrap",
      available: false,
      version: null,
      image: null,
      reason: "bubblewrap (bwrap) requires Linux",
      guarantees: [],
    };
  }
  const spawnEnv = cliSpawnEnv(env);
  let version: string | null = null;
  try {
    const { stdout } = await execFileAsync("bwrap", ["--version"], {
      env: spawnEnv,
      timeout: PROBE_TIMEOUT_MS,
      windowsHide: true,
    });
    version = stdout.trim().split(/\r?\n/)[0] ?? null;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return {
      id: "bwrap",
      available: false,
      version: null,
      image: null,
      reason:
        code === "ENOENT"
          ? "bwrap not installed (install bubblewrap or configure Docker)"
          : `bwrap unavailable: ${error instanceof Error ? error.message : String(error)}`,
      guarantees: [],
    };
  }

  try {
    await execFileAsync(
      "bwrap",
      [
        "--unshare-all",
        "--die-with-parent",
        "--new-session",
        "--cap-drop",
        "ALL",
        "--clearenv",
        "--setenv",
        "PATH",
        "/usr/local/bin:/usr/bin:/bin",
        "--tmpfs",
        "/",
        "--proc",
        "/proc",
        "--dev",
        "/dev",
        "--ro-bind",
        "/usr",
        "/usr",
        "--ro-bind-try",
        "/bin",
        "/bin",
        "--ro-bind-try",
        "/lib",
        "/lib",
        "--ro-bind-try",
        "/lib64",
        "/lib64",
        "--ro-bind-try",
        "/sbin",
        "/sbin",
        "--ro-bind-try",
        "/etc/ld.so.cache",
        "/etc/ld.so.cache",
        "--",
        "/bin/true",
      ],
      { env: spawnEnv, timeout: PROBE_TIMEOUT_MS, windowsHide: true },
    );
    return {
      id: "bwrap",
      available: true,
      version,
      image: null,
      reason: null,
      guarantees: baseGuarantees,
    };
  } catch (error) {
    return {
      id: "bwrap",
      available: false,
      version,
      image: null,
      reason: `bwrap namespace self-test failed: ${error instanceof Error ? error.message : String(error)}`,
      guarantees: [],
    };
  }
};

const probeContainerCli = async (
  cli: "docker" | "podman",
  env: NodeJS.ProcessEnv,
): Promise<SandboxBackendProbe> => {
  const spawnEnv = cliSpawnEnv(env);
  let serverVersion: string | null = null;
  try {
    const infoArgs =
      cli === "docker"
        ? ["info", "--format", "{{.ServerVersion}}"]
        : ["info", "--format", "{{.Version.Version}}"];
    const { stdout } = await execFileAsync(cli, infoArgs, {
      env: spawnEnv,
      timeout: PROBE_TIMEOUT_MS,
      windowsHide: true,
    });
    serverVersion = stdout.trim().split(/\r?\n/)[0] || null;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return {
      id: cli,
      available: false,
      version: null,
      image: null,
      reason:
        code === "ENOENT"
          ? `${cli} CLI not installed`
          : `${cli} daemon unreachable: ${error instanceof Error ? error.message : String(error)}`,
      guarantees: [],
    };
  }

  const configuredImage = envValue(env, "OMR_SANDBOX_IMAGE")?.trim() || null;
  let selectedImage: string | null = null;
  if (configuredImage) {
    try {
      await execFileAsync(cli, ["image", "inspect", configuredImage], {
        env: spawnEnv,
        timeout: PROBE_TIMEOUT_MS,
        windowsHide: true,
      });
      selectedImage = configuredImage;
    } catch {
      return {
        id: cli,
        available: false,
        version: serverVersion,
        image: null,
        reason: `configured OMR_SANDBOX_IMAGE "${configuredImage}" is not present locally (run \`${cli} pull ${configuredImage}\`)`,
        guarantees: [],
      };
    }
  } else {
    try {
      const { stdout } = await execFileAsync(
        cli,
        ["images", "--format", "{{.Repository}}:{{.Tag}}"],
        { env: spawnEnv, timeout: PROBE_TIMEOUT_MS, windowsHide: true },
      );
      selectedImage = pickLocalImage(stdout.split(/\r?\n/));
    } catch {
      selectedImage = null;
    }
    if (!selectedImage) {
      return {
        id: cli,
        available: false,
        version: serverVersion,
        image: null,
        reason: `no local sandbox base image found in ${cli} (pull debian:bookworm-slim, ubuntu:24.04, alpine:latest, or set OMR_SANDBOX_IMAGE)`,
        guarantees: [],
      };
    }
  }

  return {
    id: cli,
    available: true,
    version: serverVersion,
    image: selectedImage,
    reason: null,
    guarantees: [
      `${cli} container (--read-only rootfs, no-new-privileges)`,
      "network=none (zero external or host loopback egress)",
      "capabilities=ALL dropped + default seccomp",
      "pids-limit=128 · memory=512m · cpus=1",
      "host home & credentials never mounted",
    ],
  };
};

export const probeSandboxBackends = (
  preference?: SandboxBackendPreference,
  env: NodeJS.ProcessEnv = process.env,
): Promise<SandboxProbeSummary> => {
  const effectivePref =
    preference ??
    parseSandboxBackendPreference(envValue(env, "OMR_SANDBOX_BACKEND")) ??
    "auto";
  const disabled = isSandboxDisabled(env);
  const imageOverride = envValue(env, "OMR_SANDBOX_IMAGE")?.trim() ?? "";
  const cacheKey = `${effectivePref}|${disabled ? "1" : "0"}|${imageOverride}`;

  const existing = probeCache.get(cacheKey);
  if (existing) return existing;

  const task = (async (): Promise<SandboxProbeSummary> => {
    if (disabled) {
      const backends: SandboxBackendProbe[] = [
        {
          id: "bwrap",
          available: false,
          version: null,
          image: null,
          reason: "disabled by OMR_SANDBOX_DISABLE",
          guarantees: [],
        },
        {
          id: "docker",
          available: false,
          version: null,
          image: null,
          reason: "disabled by OMR_SANDBOX_DISABLE",
          guarantees: [],
        },
        {
          id: "podman",
          available: false,
          version: null,
          image: null,
          reason: "disabled by OMR_SANDBOX_DISABLE",
          guarantees: [],
        },
      ];
      return {
        preferred: effectivePref,
        active: null,
        backends,
        failClosed: true,
      };
    }

    const [bwrap, docker, podman] = await Promise.all([
      probeBwrap(env),
      probeContainerCli("docker", env),
      probeContainerCli("podman", env),
    ]);
    const backends: SandboxBackendProbe[] = [bwrap, docker, podman];

    let active: SandboxBackendProbe | null = null;
    if (effectivePref !== "auto") {
      const match = backends.find((b) => b.id === effectivePref);
      active = match?.available ? match : null;
    } else {
      const order: readonly SandboxBackendId[] = imageOverride
        ? ["docker", "podman", "bwrap"]
        : process.platform === "linux"
          ? ["bwrap", "docker", "podman"]
          : ["docker", "podman"];
      for (const id of order) {
        const candidate = backends.find((b) => b.id === id);
        if (candidate?.available) {
          active = candidate;
          break;
        }
      }
    }

    return {
      preferred: effectivePref,
      active,
      backends,
      failClosed: active === null,
    };
  })();

  probeCache.set(cacheKey, task);
  return task;
};

interface WorkSnapshotEntry {
  readonly bytes: number;
  readonly mtimeMs: number;
  readonly sha256: string;
}

const hashSmallFile = (filePath: string, size: number): string => {
  if (size > MAX_WORK_HASH_BYTES) return "oversized";
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
};

const snapshotWorkDir = (workDir: string): Map<string, WorkSnapshotEntry> => {
  const result = new Map<string, WorkSnapshotEntry>();
  const visit = (dir: string, relPrefix: string): void => {
    if (result.size >= MAX_WORK_SNAPSHOT_FILES) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (result.size >= MAX_WORK_SNAPSHOT_FILES) break;
      const abs = join(dir, entry.name);
      const rel = relPrefix ? posix.join(relPrefix, entry.name) : entry.name;
      let lst;
      try {
        lst = lstatSync(abs);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) continue;
      if (lst.isDirectory()) {
        visit(abs, rel);
      } else if (lst.isFile()) {
        result.set(rel, {
          bytes: lst.size,
          mtimeMs: lst.mtimeMs,
          sha256: hashSmallFile(abs, lst.size),
        });
      }
    }
  };
  visit(workDir, "");
  return result;
};

const diffWorkSnapshots = (
  before: ReadonlyMap<string, WorkSnapshotEntry>,
  after: ReadonlyMap<string, WorkSnapshotEntry>,
): SandboxDroppedFile[] => {
  const changes: SandboxDroppedFile[] = [];
  for (const [path, entry] of after) {
    const prev = before.get(path);
    if (!prev) {
      changes.push({
        path,
        bytes: entry.bytes,
        sha256: entry.sha256,
        status: "created",
      });
    } else if (prev.sha256 !== entry.sha256 || prev.bytes !== entry.bytes) {
      changes.push({
        path,
        bytes: entry.bytes,
        sha256: entry.sha256,
        status: "modified",
      });
    }
  }
  return changes.sort((a, b) => a.path.localeCompare(b.path));
};

const needsExtraNodeBind = (command: string): string | null => {
  const exec = process.execPath;
  if (basename(command).replace(/\.exe$/i, "") !== "node" && command !== exec) {
    return null;
  }
  if (
    exec.startsWith("/usr/") ||
    exec.startsWith("/bin/") ||
    exec.startsWith("/sbin/")
  ) {
    return null;
  }
  return exec;
};

export const runInSandbox = async (
  request: SandboxExecRequest,
): Promise<SandboxExecOutcome | SandboxExecFailure> => {
  request.signal?.throwIfAborted();
  const hostEnv = request.env ?? process.env;
  const probe = await probeSandboxBackends(request.backend, hostEnv);
  request.signal?.throwIfAborted();

  if (!probe.active) {
    const reasons = probe.backends
      .map((b) => `${b.id}: ${b.reason ?? "unavailable"}`)
      .join("; ");
    return {
      ok: false,
      error: `Sandbox fail-closed: no OS isolation backend available (${reasons}). Execution refused on host.`,
    };
  }

  let realTarget: string | null = null;
  let targetMount: string | null = null;
  if (request.targetPath) {
    try {
      const candidate = realpathSync(request.targetPath);
      if (statSync(candidate).isFile()) {
        realTarget = candidate;
        targetMount = `/target/${safeTargetBasename(candidate)}`;
      }
    } catch {
      realTarget = null;
      targetMount = null;
    }
  }

  if (request.runTarget && !realTarget) {
    return {
      ok: false,
      error:
        "omr_sandbox_exec with run_target=true requires a bound regular target file.",
    };
  }

  let realScriptsDir: string | null = null;
  if (request.scriptsDir) {
    try {
      realScriptsDir = realpathSync(request.scriptsDir);
    } catch {
      realScriptsDir = null;
    }
  }

  let innerArgv: string[];
  if (request.runTarget) {
    const targetArgs = (request.targetArgs ?? []).map(String);
    const body = request.strace
      ? 'cp -- "$OMR_TARGET" /tmp/.omr_target && chmod 700 /tmp/.omr_target && shift && if command -v strace >/dev/null 2>&1; then exec strace -f -s 128 -o /work/.strace.log -- "$@"; else echo "[omr-sandbox: strace not available inside sandbox; running without syscall trace]" >&2; exec "$@"; fi'
      : 'cp -- "$OMR_TARGET" /tmp/.omr_target && chmod 700 /tmp/.omr_target && shift && exec "$@"';
    innerArgv = ["/bin/sh", "-c", body, "--", "/tmp/.omr_target", ...targetArgs];
  } else if (request.argv && request.argv.length > 0) {
    innerArgv = [...request.argv];
    if (request.scriptRelPath && realScriptsDir) {
      const idx = innerArgv.findIndex((a) => a === request.scriptRelPath || a.endsWith(`/${request.scriptRelPath}`) || a.endsWith(`\\${request.scriptRelPath}`));
      const cleanRel = request.scriptRelPath.replace(/\\/g, "/").replace(/^\/+/, "");
      if (idx >= 0) innerArgv[idx] = `/scripts/${cleanRel}`;
    }
    if (probe.active.id !== "bwrap" && innerArgv[0] === process.execPath) {
      innerArgv[0] = "node";
    }
  } else if (request.command && request.command.trim()) {
    innerArgv = ["/bin/sh", "-c", request.command];
  } else {
    return {
      ok: false,
      error:
        "Sandbox execution requires `command`, `argv`, or `run_target: true`.",
    };
  }

  const workDir = join(request.sessionDir, "sandbox-work");
  mkdirSync(workDir, { recursive: true, mode: 0o700 });
  const beforeWork = snapshotWorkDir(workDir);

  const backend = probe.active;
  const backendCmd = backend.id;
  const targetBase = realTarget ? safeTargetBasename(realTarget) : null;

  let backendArgs: string[];
  if (backend.id === "bwrap") {
    backendArgs = buildBwrapInvocation({
      workDir,
      scriptsDir: realScriptsDir,
      targetPath: realTarget,
      targetBasename: targetBase,
      innerArgv,
      extraNodeBinary: needsExtraNodeBind(innerArgv[0] ?? ""),
    });
  } else {
    backendArgs = buildContainerInvocation({
      cli: backend.id,
      image: backend.image!,
      workDir,
      scriptsDir: realScriptsDir,
      targetPath: realTarget,
      targetBasename: targetBase,
      innerArgv,
      uid: typeof process.getuid === "function" ? process.getuid() : null,
      gid: typeof process.getgid === "function" ? process.getgid() : null,
    });
  }

  const timeoutSec =
    request.timeoutSec !== undefined && Number.isFinite(request.timeoutSec)
      ? Math.max(1, Math.min(300, Math.round(request.timeoutSec)))
      : SANDBOX_DEFAULT_TIMEOUT_SEC;

  const started = performance.now();
  const stdout = new BoundedCapture();
  const stderr = new BoundedCapture();
  let timedOut = false;
  let aborted = false;

  return await resources.run(
    "script",
    () =>
      new Promise<SandboxExecOutcome | SandboxExecFailure>((settle) => {
        const child = spawn(backendCmd, backendArgs, {
          cwd: request.sessionDir,
          env: cliSpawnEnv(hostEnv),
          stdio: ["pipe", "pipe", "pipe"],
          detached: process.platform !== "win32",
          windowsHide: true,
        });
        let cleanup: Promise<void> | undefined;
        const stop = (): Promise<void> =>
          (cleanup ??= terminateOwnedProcess(
            child.pid,
            process.platform !== "win32",
            child,
            200,
          ));
        const killGroup = (): void => {
          void stop().catch(() => {});
        };
        const timer = setTimeout(() => {
          timedOut = true;
          killGroup();
        }, timeoutSec * 1_000);
        const onAbort = (): void => {
          aborted = true;
          killGroup();
        };
        request.signal?.addEventListener("abort", onAbort, { once: true });
        if (request.signal?.aborted) onAbort();

        child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
        child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
        child.stdin.on("error", () => {});
        child.stdin.end(request.stdin ?? "");

        child.once("error", (error) => {
          clearTimeout(timer);
          request.signal?.removeEventListener("abort", onAbort);
          settle({
            ok: false,
            error: `Unable to start sandbox backend ${backendCmd}: ${error.message}`,
          });
        });

        child.once("close", async (exitCode, signal) => {
          clearTimeout(timer);
          request.signal?.removeEventListener("abort", onAbort);
          try {
            await (cleanup ??
              terminateOwnedProcess(
                child.pid,
                process.platform !== "win32",
                child,
                100,
              ));
          } catch {
            // Best-effort cleanup already attempted
          }
          const afterWork = snapshotWorkDir(workDir);
          const workChanges = diffWorkSnapshots(beforeWork, afterWork);
          settle({
            ok: exitCode === 0 && !timedOut && !aborted,
            backend: backend.id,
            image: backend.image,
            exitCode,
            signal,
            timedOut,
            aborted,
            durationMs: Math.round(performance.now() - started),
            stdout: stdout.text(),
            stderr: stderr.text(),
            droppedBytes: stdout.dropped + stderr.dropped,
            workDir,
            targetMount,
            guarantees: {
              network: "none",
              hostHomeVisible: false,
              targetReadOnly: Boolean(targetMount),
              capabilities: "none",
              seccomp: backend.id !== "bwrap",
              cgroupLimits: backend.id !== "bwrap",
            },
            workChanges,
          });
        });
      }),
    request.signal,
  );
};

export const renderSandboxOutcome = (outcome: SandboxExecOutcome): string => {
  const status = outcome.timedOut
    ? "TIMED OUT"
    : outcome.aborted
      ? "ABORTED"
      : outcome.exitCode === 0
        ? "exit 0"
        : `exit ${String(outcome.exitCode ?? outcome.signal ?? "unknown")}`;
  const header = `omr_sandbox_exec (${outcome.backend}${outcome.image ? `:${outcome.image}` : ""}) → ${status} in ${outcome.durationMs} ms`;
  const lines = [
    header,
    `isolation: network=none · host_home=hidden · capabilities=none · target=${outcome.targetMount ? `${outcome.targetMount} (ro)` : "none"} · work=${outcome.workDir}`,
  ];
  if (outcome.workChanges.length > 0) {
    lines.push(
      `work changes (${outcome.workChanges.length}):\n${outcome.workChanges
        .slice(0, 20)
        .map(
          (f) =>
            `  - [${f.status}] /work/${f.path} (${f.bytes} B · sha256:${f.sha256.slice(0, 12)}…)`,
        )
        .join("\n")}`,
    );
  }
  lines.push(`--- stdout ---\n${outcome.stdout || "(empty)"}`);
  lines.push(`--- stderr ---\n${outcome.stderr || "(empty)"}`);
  return lines.join("\n");
};

export const sandboxExecTool = (deps: {
  readonly sessionDir: () => string;
  readonly currentTarget: () => string | null;
  readonly scriptsDir: () => string | null;
  readonly env: NodeJS.ProcessEnv;
  readonly sandboxBackend: () => SandboxBackendPreference;
  readonly checkAllowed?: () => { readonly allowed: boolean; readonly reason: string | null };
}): LocalTool => ({
  definition: {
    type: "function",
    function: {
      name: "omr_sandbox_exec",
      description:
        "Execute the bound target binary or an analysis command inside a real fail-closed OS/container sandbox (bwrap / docker / podman) with network=none, no host home/secrets mounted, read-only target at /target/<name>, and disposable scratch /work. Fails closed if no OS isolation backend is available.",
      parameters: {
        type: "object",
        properties: {
          run_target: {
            type: "boolean",
            description:
              "Copy the read-only mounted target to ephemeral /tmp inside the sandbox and execute it.",
          },
          args: {
            type: "array",
            items: { type: "string" },
            description: "CLI arguments passed to the target when run_target is true.",
          },
          command: {
            type: "string",
            description: "POSIX /bin/sh command executed inside /work when run_target is false.",
          },
          stdin: {
            type: "string",
            description: "Optional text piped to stdin.",
          },
          timeout_s: {
            type: "integer",
            minimum: 1,
            maximum: SANDBOX_MAX_TIMEOUT_SEC,
            description: "Timeout in seconds (1–60, default 15).",
          },
          strace: {
            type: "boolean",
            description: "When run_target is true and strace exists in sandbox, trace syscalls into /work/.strace.log.",
          },
        },
        additionalProperties: false,
      },
    },
  },
  backend: "sandbox",
  readOnly: () => false,
  invoke: async (args, signal) => {
    const decision = deps.checkAllowed?.();
    if (decision && !decision.allowed) {
      throw new Error(decision.reason ?? "omr_sandbox_exec denied by active mode");
    }
    const runTarget = args["run_target"] === true;
    const command = asString(args["command"]);
    const targetArgs = asArray(args["args"]).map((v) => String(v));
    const stdin = typeof args["stdin"] === "string" ? args["stdin"] : undefined;
    const timeoutRaw = asNumber(args["timeout_s"]);
    const timeoutSec =
      timeoutRaw !== null
        ? Math.max(1, Math.min(SANDBOX_MAX_TIMEOUT_SEC, Math.trunc(timeoutRaw)))
        : SANDBOX_DEFAULT_TIMEOUT_SEC;
    const outcome = await runInSandbox({
      sessionDir: deps.sessionDir(),
      runTarget,
      targetPath: deps.currentTarget(),
      targetArgs,
      scriptsDir: deps.scriptsDir(),
      ...(command ? { command } : {}),
      ...(stdin !== undefined ? { stdin } : {}),
      timeoutSec,
      strace: args["strace"] === true,
      backend: deps.sandboxBackend(),
      env: deps.env,
      signal,
    });
    if ("error" in outcome) {
      return {
        tool: "omr_sandbox_exec",
        text: outcome.error,
        isError: true,
        durationMs: 0,
        evidenceIds: [],
        structuredContent: outcome,
      };
    }
    return {
      tool: "omr_sandbox_exec",
      text: renderSandboxOutcome(outcome),
      isError: !outcome.ok,
      durationMs: outcome.durationMs,
      evidenceIds: [],
      structuredContent: outcome,
    };
  },
});
