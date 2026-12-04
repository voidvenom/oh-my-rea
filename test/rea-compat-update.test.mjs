import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { parseArgs } from "../dist/args.js";
import {
  CORE_REQUIRED_REA_TOOLS,
  RECOMMENDED_REA_TOOLS,
  ReaCompatError,
  evaluateReaCompatibility,
  formatReaCompatSummary,
  parseReaCompatMode,
} from "../dist/reaCompat.js";
import { createRuntime } from "../dist/sdk.js";
import { buildPackageUpdateInvocation, detectInstallManager, runUpdate, updateCommandText } from "../dist/setup.js";
import { FakeModel, FakeRea } from "../dist/testing/fakes.js";

const ALL_TOOLS = [...CORE_REQUIRED_REA_TOOLS, ...RECOMMENDED_REA_TOOLS];
const codes = (report) => report.findings.map((finding) => finding.code);
const payloadFor = (extra = {}) => ({
  result: {
    server_identity: {
      package: { version: "7.0.0" },
      negotiated_protocol_version: "2025-11-25",
      catalog: { digests: { combined_sha256: "ab".repeat(32) } },
      protocol_features: { elicitation: false },
      ...extra,
    },
  },
});

describe("Step 6: REA compatibility gate", () => {
  it("accepts REA 7.0.0 with the full tool contract and notes that elicitation is server-inactive", () => {
    const report = evaluateReaCompatibility({ serverVersion: "7.0.0", toolNames: ALL_TOOLS, binarySessionPayload: payloadFor(), env: {} });
    assert.equal(report.status, "compatible");
    assert.equal(report.version, "7.0.0");
    assert.equal(report.protocol_version, "2025-11-25");
    assert.equal(report.catalog_digest, "ab".repeat(32));
    assert.deepEqual(codes(report), ["elicitation_server_inactive"]);
    assert.match(formatReaCompatSummary(report), /^compatible · REA 7\.0\.0/);
  });

  it("flags a major version ahead as degraded and an old major as incompatible", () => {
    assert.equal(evaluateReaCompatibility({ serverVersion: "8.1.0", toolNames: ALL_TOOLS, env: {} }).status, "degraded");
    const old = evaluateReaCompatibility({ serverVersion: "5.9.0", toolNames: ALL_TOOLS, env: {} });
    assert.equal(old.status, "incompatible");
    assert.ok(codes(old).includes("version_too_old"));
  });

  it("flags missing core tools as incompatible and missing recommended tools as degraded", () => {
    const core = evaluateReaCompatibility({ serverVersion: "7.0.0", toolNames: ["close_binary"], env: {} });
    assert.equal(core.status, "incompatible");
    assert.ok(codes(core).includes("core_tools_missing"));
    const optional = evaluateReaCompatibility({ serverVersion: "7.0.0", toolNames: [...CORE_REQUIRED_REA_TOOLS], env: {} });
    assert.equal(optional.status, "degraded");
    assert.ok(codes(optional).includes("optional_tools_missing"));
  });

  it("keeps an unversioned test double non-fatal and reports an unknown status", () => {
    const report = evaluateReaCompatibility({ toolNames: [...CORE_REQUIRED_REA_TOOLS], env: {} });
    assert.equal(report.status, "unknown");
    assert.deepEqual(codes(report), ["version_unknown"]);
  });

  it("enforces OMR_REA_EXPECTED_VERSION and OMR_REA_EXPECTED_CATALOG_DIGEST pins", () => {
    const base = { serverVersion: "7.0.3", toolNames: ALL_TOOLS, binarySessionPayload: payloadFor() };
    assert.equal(evaluateReaCompatibility({ ...base, env: { OMR_REA_EXPECTED_VERSION: "7" } }).status, "compatible");
    assert.equal(evaluateReaCompatibility({ ...base, env: { OMR_REA_EXPECTED_VERSION: "v7.0.3" } }).status, "compatible");
    const wrongVersion = evaluateReaCompatibility({ ...base, env: { OMR_REA_EXPECTED_VERSION: "7.1" } });
    assert.equal(wrongVersion.status, "incompatible");
    assert.ok(codes(wrongVersion).includes("version_pin_mismatch"));
    assert.equal(evaluateReaCompatibility({ ...base, env: { OMR_REA_EXPECTED_CATALOG_DIGEST: "abab" } }).status, "compatible");
    const wrongDigest = evaluateReaCompatibility({ ...base, env: { OMR_REA_EXPECTED_CATALOG_DIGEST: "ffff" } });
    assert.ok(codes(wrongDigest).includes("catalog_digest_mismatch"));
    const noDigest = evaluateReaCompatibility({ serverVersion: "7.0.0", toolNames: ALL_TOOLS, env: { OMR_REA_EXPECTED_CATALOG_DIGEST: "ab" } });
    assert.ok(codes(noDigest).includes("catalog_digest_mismatch"));
  });

  it("warns about an unverified MCP protocol and honours OMR_REA_COMPAT=off", () => {
    const protocol = evaluateReaCompatibility({
      serverVersion: "7.0.0", toolNames: ALL_TOOLS, binarySessionPayload: payloadFor({ negotiated_protocol_version: "2099-01-01" }), env: {},
    });
    assert.ok(codes(protocol).includes("protocol_mismatch"));
    const off = evaluateReaCompatibility({ serverVersion: "1.0.0", toolNames: [], env: { OMR_REA_COMPAT: "off" } });
    assert.equal(off.status, "compatible");
    assert.deepEqual(off.findings, []);
    assert.equal(parseReaCompatMode("STRICT"), "strict");
    assert.equal(parseReaCompatMode(undefined), "warn");
    assert.equal(parseReaCompatMode("0"), "off");
  });

  const runtimeFor = async (root, serverVersion, extraEnv = {}) => createRuntime({
    cwd: root, sessionsRootDir: root,
    env: { PATH: process.env.PATH, XDG_CONFIG_HOME: root, OMR_MODEL: "gpt-4.1", OPENAI_API_KEY: "fixture", ...extraEnv },
    adapters: {
      connectRea: async (dir) => new FakeRea(dir, { serverVersion }),
      createModelClient: () => new FakeModel([{ content: "ok" }]),
    },
  });

  it("strict mode refuses an incompatible REA, while warn mode continues and records the finding", async () => {
    const root = await mkdtemp(join(tmpdir(), "omr-compat-runtime-"));
    let strict;
    let warn;
    try {
      strict = await runtimeFor(root, "5.1.0", { OMR_REA_COMPAT: "strict" });
      const refused = await strict.run("hello");
      assert.notEqual(refused.outcome.status, "completed");
      const strictEvents = (await strict.readEvents({ limit: 1000 })).filter((event) => event.type === "rea.compat");
      assert.equal(strictEvents.length, 1);
      assert.equal(strictEvents[0].data.status, "incompatible");

      const sibling = await mkdtemp(join(tmpdir(), "omr-compat-runtime-warn-"));
      try {
        warn = await runtimeFor(sibling, "5.1.0");
        const proceeds = await warn.run("hello");
        assert.equal(proceeds.outcome.status, "completed");
        const events = (await warn.readEvents({ limit: 1000 })).filter((event) => event.type === "rea.compat");
        assert.equal(events[0].data.status, "incompatible");
        assert.equal(events[0].data.mode, "warn");
      } finally {
        await warn?.close();
        await rm(sibling, { recursive: true, force: true });
      }
    } finally {
      await strict?.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("/doctor json exposes rea_compat", async () => {
    const root = await mkdtemp(join(tmpdir(), "omr-compat-doctor-"));
    let runtime;
    try {
      runtime = await runtimeFor(root, "7.0.0");
      const result = await runtime.command("/doctor json");
      assert.equal(result.exitCode, 0);
      assert.equal(result.commandResult.rea_compat.schema, "omr-rea-compat/v1");
      assert.equal(result.commandResult.rea_compat.version, "7.0.0");
      assert.equal(result.commandResult.rea_compat.supported_range, ">=6.0.0 <8.0.0");
    } finally {
      await runtime?.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("ReaCompatError carries the report", () => {
    const report = evaluateReaCompatibility({ serverVersion: "5.0.0", toolNames: ALL_TOOLS, env: {} });
    const error = new ReaCompatError(report);
    assert.equal(error.report, report);
    assert.match(error.message, /strict mode/);
  });
});

describe("Step 6: install-aware update", () => {
  it("parses `omr update --check` and rejects other update arguments", () => {
    assert.deepEqual(parseArgs(["node", "omr", "update", "--check"]).subcommand, { name: "update", args: ["--check"] });
    assert.deepEqual(parseArgs(["node", "omr", "update"]).subcommand, { name: "update", args: [] });
    assert.equal(parseArgs(["node", "omr", "update", "--bogus"]).subcommand, undefined);
    assert.equal(parseArgs(["node", "omr", "--offline", "x"]).offline, true);
    assert.equal(parseArgs(["node", "omr", "--airgap", "x"]).offline, true);
  });

  it("detects checkout, npx, bun, pnpm, yarn and npm installs on POSIX and Windows paths", async () => {
    const root = await mkdtemp(join(tmpdir(), "omr-install-detect-"));
    try {
      const checkout = join(root, "checkout");
      await mkdir(join(checkout, ".git"), { recursive: true });
      const lookup = (name) => `/usr/bin/${name}`;
      const manager = (path, env = {}, platform = "linux") => detectInstallManager(path, env, platform, lookup);
      const hit = manager(checkout);
      assert.equal(hit.manager, "checkout");
      assert.equal(hit.manual, true);
      assert.match(hit.command, /git pull/);
      assert.equal(manager(join(root, "node_modules", "x")).manager, "npm");
      assert.equal(manager("/home/u/.npm/_npx/abc123/node_modules/oh-my-rea").manager, "npx");
      assert.equal(manager("/home/u/.npm/_npx/abc123/node_modules/oh-my-rea").manual, true);
      const bun = manager("/home/u/.bun/install/global/node_modules/oh-my-rea");
      assert.equal(bun.manager, "bun");
      assert.deepEqual(bun.invocation, { command: "/usr/bin/bun", args: ["add", "-g"] });
      assert.equal(manager("/opt/bunhome/install/global/node_modules/x", { BUN_INSTALL: "/opt/bunhome" }).manager, "bun");
      assert.equal(manager("/home/u/.local/share/pnpm/global/5/node_modules/oh-my-rea").manager, "pnpm");
      assert.equal(manager("/srv/pnpm-home/global/5/node_modules/x", { PNPM_HOME: "/srv/pnpm-home" }).manager, "pnpm");
      assert.equal(manager("/home/u/.config/yarn/global/node_modules/oh-my-rea").manager, "yarn");
      assert.equal(manager("/usr/local/lib/node_modules/oh-my-rea").manager, "npm");
      assert.equal(manager("C:\\Users\\u\\.bun\\install\\global\\node_modules\\oh-my-rea", {}, "win32").manager, "bun");
      assert.equal(manager("C:\\Users\\u\\AppData\\Local\\pnpm\\global\\5\\node_modules\\oh-my-rea", {}, "win32").manager, "pnpm");
      assert.equal(manager("C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\oh-my-rea", {}, "win32").manager, "npm");
      assert.equal(manager("").manager, "npm");
      assert.equal(buildPackageUpdateInvocation("pnpm", "x@latest", {}, "linux", lookup).args.join(" "), "add -g x@latest");
      assert.equal(buildPackageUpdateInvocation("yarn", "x@latest", {}, "linux", lookup).args.join(" "), "global add x@latest");
      assert.equal(buildPackageUpdateInvocation("bun", "x@latest", {}, "linux", () => undefined), null);
      assert.equal(buildPackageUpdateInvocation("checkout", "x", {}, "linux", lookup), null);
      assert.equal(updateCommandText("bun", "x@latest"), "bun add -g x@latest");
      assert.equal(updateCommandText("npm", "x@latest"), "npm install --global x@latest");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  const withFixture = async (fn) => {
    const root = await mkdtemp(join(tmpdir(), "omr-update-managers-"));
    const requests = [];
    const registry = createServer((req, res) => {
      requests.push(req.url);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ version: req.url?.includes("oh-my-rea") ? "99.0.0" : "7.0.0" }));
    });
    await new Promise((ready) => registry.listen(0, "127.0.0.1", ready));
    try {
      const bin = join(root, "bin");
      await mkdir(bin, { recursive: true });
      await mkdir(join(root, "config", "rea"), { recursive: true });
      await symlink(process.execPath, join(bin, "node"));
      const calls = join(root, "calls.log");
      const shim = async (name) => {
        await writeFile(join(bin, name), `#!/bin/sh\necho "${name} $*" >> ${JSON.stringify(calls)}\nexit 0\n`);
        await chmod(join(bin, name), 0o755);
      };
      await writeFile(join(bin, "rea"), '#!/usr/bin/env node\nconsole.log("rea 7.0.0");\n');
      await chmod(join(bin, "rea"), 0o755);
      const env = (extra = {}) => ({
        PATH: bin, HOME: root, XDG_CONFIG_HOME: join(root, "config"),
        npm_config_registry: `http://127.0.0.1:${registry.address().port}/`, ...extra,
      });
      const capture = async (run) => {
        let out = "";
        let err = "";
        const stdout = process.stdout.write.bind(process.stdout);
        const stderr = process.stderr.write.bind(process.stderr);
        process.stdout.write = (chunk) => { out += String(chunk); return true; };
        process.stderr.write = (chunk) => { err += String(chunk); return true; };
        try { return { code: await run(), out, err }; } finally { process.stdout.write = stdout; process.stderr.write = stderr; }
      };
      const readCalls = () => readFile(calls, "utf8").then((text) => text.trim().split("\n"), () => []);
      await fn({ root, env, shim, capture, readCalls, requests });
    } finally {
      registry.close();
      await rm(root, { recursive: true, force: true });
    }
  };
  const posixOnly = { skip: process.platform === "win32" && "POSIX shell shim fixture" };

  it("runs the bun that owns the install, never npm, and reports the manager", posixOnly, async () => {
    await withFixture(async ({ root, env, shim, capture, readCalls }) => {
      await shim("npm");
      await shim("bun");
      const bunRoot = join(root, ".bun", "install", "global", "node_modules", "oh-my-rea");
      const run = await capture(() => runUpdate(env(), undefined, { omrRoot: bunRoot }));
      assert.equal(run.code, 0, run.err);
      assert.match(run.out, /updating omr .* via bun/);
      assert.deepEqual(await readCalls(), ["bun add -g oh-my-rea@latest"]);
    });
  });

  it("uses pnpm for a pnpm install and npm for a plain install", posixOnly, async () => {
    await withFixture(async ({ root, env, shim, capture, readCalls }) => {
      await shim("npm");
      await shim("pnpm");
      const pnpmRoot = join(root, ".local", "share", "pnpm", "global", "5", "node_modules", "oh-my-rea");
      assert.equal((await capture(() => runUpdate(env(), undefined, { omrRoot: pnpmRoot }))).code, 0);
      const npmRoot = join(root, "lib", "node_modules", "oh-my-rea");
      assert.equal((await capture(() => runUpdate(env(), undefined, { omrRoot: npmRoot }))).code, 0);
      assert.deepEqual(await readCalls(), ["pnpm add -g oh-my-rea@latest", "npm install --global oh-my-rea@latest"]);
    });
  });

  it("fails clearly when the owning manager is not on PATH and leaves a manual command", posixOnly, async () => {
    await withFixture(async ({ root, env, shim, capture, readCalls }) => {
      await shim("npm");
      const bunRoot = join(root, ".bun", "install", "global", "node_modules", "oh-my-rea");
      const run = await capture(() => runUpdate(env(), undefined, { omrRoot: bunRoot }));
      assert.equal(run.code, 1);
      assert.match(run.err, /bun/);
      assert.match(run.err, /bun add -g oh-my-rea@latest/);
      assert.deepEqual(await readCalls(), [], "npm must not be used as a fallback");
    });
  });

  it("prints a manual note for an ephemeral npx install instead of installing", posixOnly, async () => {
    await withFixture(async ({ root, env, shim, capture, readCalls }) => {
      await shim("npm");
      const npxRoot = join(root, ".npm", "_npx", "abc", "node_modules", "oh-my-rea");
      const run = await capture(() => runUpdate(env(), undefined, { omrRoot: npxRoot }));
      assert.equal(run.code, 0);
      assert.match(run.out, /npx cache/);
      assert.match(run.out, /npx oh-my-rea@latest/);
      assert.deepEqual(await readCalls(), []);
    });
  });

  it("--check reports manager and exact command without installing", posixOnly, async () => {
    await withFixture(async ({ root, env, shim, capture, readCalls }) => {
      await shim("npm");
      await shim("bun");
      const bunRoot = join(root, ".bun", "install", "global", "node_modules", "oh-my-rea");
      const run = await capture(() => runUpdate(env(), undefined, { omrRoot: bunRoot, checkOnly: true }));
      assert.equal(run.code, 0, run.err);
      assert.match(run.out, /omr .* → 99\.0\.0 \(bun\) — run: bun add -g oh-my-rea@latest/);
      assert.match(run.out, /rea 7\.0\.0 \(npm\) — up to date/);
      assert.deepEqual(await readCalls(), []);
    });
  });

  it("refuses to contact the registry in offline/air-gap mode", posixOnly, async () => {
    await withFixture(async ({ root, env, shim, capture, readCalls, requests }) => {
      await shim("npm");
      for (const extra of [{ OMR_OFFLINE: "1" }, { OMR_AIRGAP: "true" }]) {
        const run = await capture(() => runUpdate(env(extra), undefined, { omrRoot: join(root, "lib", "node_modules", "oh-my-rea") }));
        assert.equal(run.code, 1);
        assert.match(run.err, /Offline\/air-gap mode is on/);
      }
      await writeFile(join(root, "config", "rea", "omr-model.json"), JSON.stringify({ offline: true }));
      const fromSaved = await capture(() => runUpdate(env(), undefined, { omrRoot: join(root, "lib", "node_modules", "oh-my-rea"), checkOnly: true }));
      assert.equal(fromSaved.code, 1);
      assert.match(fromSaved.err, /Offline\/air-gap mode is on/);
      assert.deepEqual(requests, [], "no registry request may be made while offline");
      assert.deepEqual(await readCalls(), []);
    });
  });
});
