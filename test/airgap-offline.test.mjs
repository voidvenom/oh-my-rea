import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  AirgapBlockedError,
  buildOfflineSummary,
  isLoopbackHost,
  isLoopbackUrl,
  isOfflineMode,
  offlineModeSource,
} from "../dist/airgap.js";
import { parseArgs } from "../dist/args.js";
import { discoverLocalRouters } from "../dist/localRouters.js";
import { ModelClient, probeEndpointConnectivity, resolveProxyForEndpoint } from "../dist/model.js";
import { resolveLimits } from "../dist/modelLimits.js";
import { SessionPolicy } from "../dist/policy.js";
import { refreshAllProviders } from "../dist/providers.js";
import { createRuntime } from "../dist/sdk.js";
import { runUpdate } from "../dist/setup.js";
import { FakeRea } from "../dist/testing/fakes.js";
import { BudgetModelClient, UsageLedger } from "../dist/usage.js";

const scratch = async (fn) => {
  const root = await mkdtemp(join(tmpdir(), "omr-airgap-"));
  try { await fn(root); } finally { await rm(root, { recursive: true, force: true }); }
};
const clientFor = (baseUrl, over = {}) => new ModelClient({
  providerId: "custom", protocol: "openai-chat", baseUrl, model: "m", apiKey: "k", apiKeyEnv: "T",
  maxTokens: 100, temperature: null, maxSteps: 1, timeoutMs: 2000, maxRetries: 0,
  capabilities: { contextWindow: 4096, maxOutputTokens: 100 }, ...over,
});
const stream = (client) => client.stream([{ role: "user", content: "hi" }], [], undefined, () => {});
const usage = { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 };
const sse = (res) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }], usage })}\n\ndata: [DONE]\n\n`);
};

describe("Step 7: air-gap mode switches", () => {
  it("parses --offline and --airgap", () => {
    assert.equal(parseArgs(["node", "omr", "--offline"]).offline, true);
    assert.equal(parseArgs(["node", "omr", "--airgap"]).offline, true);
    assert.equal(parseArgs(["node", "omr"]).offline, false);
  });

  it("resolves env, saved config and the explicit-off override with the right source", () => {
    assert.equal(isOfflineMode({}), false);
    assert.equal(isOfflineMode({ OMR_OFFLINE: "1" }), true);
    assert.equal(isOfflineMode({ OMR_AIRGAP: "true" }), true);
    assert.equal(isOfflineMode({}, { offline: true }), true);
    assert.equal(isOfflineMode({ OMR_OFFLINE: "0" }, { offline: true }), false, "explicit env off beats the saved setting");
    assert.equal(offlineModeSource({}, null, true), "cli");
    assert.equal(offlineModeSource({ OMR_OFFLINE: "1" }, null), "env");
    assert.equal(offlineModeSource({}, { offline: true }), "config");
    assert.equal(offlineModeSource({ OMR_OFFLINE: "0" }, { offline: true }, true), "off", "/offline off wins over --offline");
    const summary = buildOfflineSummary({ OMR_OFFLINE: "1" }, "https://api.example.com/v1", false, null);
    assert.equal(summary.enabled, true);
    assert.equal(summary.active_endpoint_loopback, false);
    assert.ok(summary.blocked_surfaces.length > 0);
    assert.equal(buildOfflineSummary({}, null).enabled, false);
  });

  it("treats only loopback hosts as local", () => {
    for (const url of ["http://127.0.0.1:11434/v1", "http://localhost:1234", "http://[::1]:8080/x"]) assert.equal(isLoopbackUrl(url), true, url);
    for (const url of ["https://api.openai.com/v1", "http://10.0.0.5:11434", "not a url"]) assert.equal(isLoopbackUrl(url), false, url);
    assert.equal(isLoopbackHost("127.999.0.1"), false);
    assert.equal(isLoopbackHost("127.0.0.1"), true);
  });
});

describe("Step 7: network guards", () => {
  it("blocks a non-loopback model endpoint before any request and bills nothing", async () => {
    await scratch(async (root) => {
      let fetched = 0;
      const realFetch = globalThis.fetch;
      globalThis.fetch = async (...args) => { fetched += 1; return realFetch(...args); };
      try {
        const ledger = new UsageLedger(root);
        const model = new BudgetModelClient(clientFor("https://api.example.invalid/v1", { offline: true }), ledger, "primary");
        await assert.rejects(stream(model), (error) => error instanceof AirgapBlockedError && error.unbilled === true);
        assert.equal(fetched, 0);
        assert.equal(ledger.snapshot().totalTokens, 0);
      } finally { globalThis.fetch = realFetch; }
    });
  });

  it("still serves a loopback model even when a proxy is configured", async () => {
    const hits = [];
    const server = createHttpServer((req, res) => { hits.push(req.url); req.resume(); req.on("end", () => sse(res)); });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const url = `http://127.0.0.1:${server.address().port}`;
      assert.equal(resolveProxyForEndpoint("https://api.example.com/v1", { OMR_OFFLINE: "1", HTTPS_PROXY: "http://10.0.0.1:8080" }), null);
      const result = await stream(clientFor(url, { offline: () => true }));
      assert.equal(result.content, "ok");
      assert.equal(hits.length, 1);
    } finally { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
  });

  it("probeEndpointConnectivity never resolves or dials a non-loopback host when offline", async () => {
    const blocked = await probeEndpointConnectivity("https://api.example.invalid/v1", 500, 500, { OMR_OFFLINE: "1", HTTPS_PROXY: "http://10.0.0.1:8080" });
    assert.deepEqual({ ok: blocked.ok, reason: blocked.reason, viaProxy: blocked.viaProxy, latencyMs: blocked.latencyMs }, { ok: false, reason: "OFFLINE_BLOCKED", viaProxy: null, latencyMs: 0 });
    const tcp = createTcpServer((socket) => socket.end());
    await new Promise((resolve) => tcp.listen(0, "127.0.0.1", resolve));
    try {
      const local = await probeEndpointConnectivity(`http://127.0.0.1:${tcp.address().port}`, 1000, 1000, { OMR_OFFLINE: "1" });
      assert.equal(local.ok, true);
    } finally { await new Promise((resolve) => tcp.close(resolve)); }
  });

  it("resolveLimits skips models.dev and non-loopback lookups offline but keeps the disk cache", async () => {
    await scratch(async (root) => {
      const env = { XDG_CONFIG_HOME: root, OMR_OFFLINE: "1" };
      let fetched = 0; let liveCalls = 0;
      const sources = { env, fetchImpl: async () => { fetched += 1; throw new Error("must not fetch"); }, live: async () => { liveCalls += 1; return { contextWindow: 1 }; } };
      assert.equal(await resolveLimits("deepseek", "https://api.deepseek.com", "deepseek-v4-pro", sources), null);
      assert.equal(fetched, 0);
      assert.equal(liveCalls, 0);

      const online = { XDG_CONFIG_HOME: root };
      const warmed = await resolveLimits("custom", "https://gw.example/v1", "m", { env: online, live: async () => ({ contextWindow: 123_000 }) });
      assert.equal(warmed?.metadata.contextWindow, 123_000);
      const cached = await resolveLimits("custom", "https://gw.example/v1", "m", { ...sources });
      assert.equal(cached?.origin, "cache");
      assert.equal(fetched, 0);
    });
  });

  it("marks cloud providers offline-blocked and still reads a loopback catalog", async () => {
    let cloudHits = 0;
    const realFetch = globalThis.fetch;
    const server = createHttpServer((req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ data: [{ id: "local-model" }] })); });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    globalThis.fetch = async (url, ...rest) => {
      if (!String(url).startsWith("http://127.0.0.1")) cloudHits += 1;
      return realFetch(url, ...rest);
    };
    try {
      const base = { name: "x", protocol: "openai-chat", headers: {}, models: [], apiKey: "k", apiKeyEnv: "K", keySource: "env K", envHint: "K", connected: true, local: false, liveLoaded: false };
      const providers = [
        { ...base, id: "cloud", baseUrl: "https://api.cloud.invalid/v1" },
        { ...base, id: "ollama", baseUrl: `http://127.0.0.1:${server.address().port}/v1`, local: true },
      ];
      const [cloud, local] = await refreshAllProviders(providers, undefined, { OMR_OFFLINE: "1" });
      assert.equal(cloud.catalogStatus, "offline-blocked");
      assert.equal(cloudHits, 0);
      assert.notEqual(local.catalogStatus, "offline-blocked");
    } finally { globalThis.fetch = realFetch; server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
  });

  it("denies network surfaces in normal mode when offline and allows local work", () => {
    const policy = new SessionPolicy("normal");
    assert.equal(policy.summary().network, "host");
    policy.setOffline(true);
    assert.equal(policy.summary().network, "none");
    assert.equal(policy.summary().offline, true);
    assert.equal(policy.checkBrowserTool("camofox_create_tab", { url: "https://example.com" }).allowed, false);
    assert.equal(policy.checkBrowserTool("omr_browser", { action: "status" }).allowed, true);
    assert.equal(policy.checkScriptRun({ network: true }).allowed, false);
    assert.equal(policy.checkScriptRun({ network: false }).allowed, true);
    assert.equal(policy.checkViewImage("https://example.com/a.png").allowed, false);
    assert.equal(policy.checkViewImage("/tmp/a.png").allowed, true);
    policy.ingestToolAvailability({ tool_availability: { groups: [{ names: ["fetch_remote_thing"], effects: ["accessesNetwork"] }, { names: ["list_procedures"], effects: ["idempotent"] }] } });
    const net = policy.checkReaTool("fetch_remote_thing", false);
    assert.equal(net.allowed, false);
    assert.equal(net.code, "offline_no_network");
    assert.equal(policy.checkReaTool("list_procedures", true).allowed, true);
    assert.equal(policy.checkScreenshot("browser").allowed, false);
    assert.equal(policy.checkScreenshot("browser").code, "offline_no_network");
    assert.equal(policy.checkScreenshot("binary").allowed, true);
    policy.setOffline(false);
    assert.equal(policy.checkReaTool("fetch_remote_thing", false).allowed, true);
  });

  it("discoverLocalRouters drops non-loopback caller candidates when offline", async () => {
    let hits = 0;
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (...args) => { hits += 1; return realFetch(...args); };
    try {
      const found = await discoverLocalRouters({
        env: { OMR_OFFLINE: "1" },
        signal: AbortSignal.timeout(1000),
        candidates: [{ origin: "https://router.example.invalid", apiBase: "https://router.example.invalid/v1", explicit: "9router" }],
      });
      assert.deepEqual(found, []);
      assert.equal(hits, 0);
    } finally { globalThis.fetch = realFetch; }
  });
});

describe("Step 7: runtime integration", () => {
  const runtimeFor = (root, extra = {}) => createRuntime({
    cwd: root, sessionsRootDir: root, noModel: true,
    env: { PATH: process.env.PATH, XDG_CONFIG_HOME: root },
    adapters: { connectRea: async (dir) => new FakeRea(dir, { serverVersion: "7.0.0" }) },
    ...extra,
  });

  it("starts offline via the SDK option and toggles with /offline, persisting only on --save", async () => {
    await scratch(async (root) => {
      const runtime = await runtimeFor(root, { offline: true });
      try {
        const snapshot = await runtime.snapshot();
        assert.equal(snapshot.policy.offline, true);
        assert.equal(snapshot.policy.network, "none");
        const status = await runtime.command("/offline status");
        assert.equal(status.commandResult.enabled, true);
        assert.equal(status.commandResult.source, "cli");

        const bad = await runtime.command("/offline sideways");
        assert.notEqual(bad.outcome.status, "completed");

        const off = await runtime.command("/offline off --save");
        assert.equal(off.commandResult.enabled, false);
        assert.equal(off.commandResult.source, "off");
        assert.equal((await runtime.snapshot()).policy.offline, false);
        const configPath = join(root, "rea", "omr-model.json");
        assert.equal(JSON.parse(await readFile(configPath, "utf8")).offline, undefined);

        const on = await runtime.command("/airgap on --save");
        assert.equal(on.commandResult.enabled, true);
        assert.equal(on.commandResult.source, "config");
        assert.equal(JSON.parse(await readFile(configPath, "utf8")).offline, true);
        assert.equal((await runtime.snapshot()).policy.offline, true);
        const meta = JSON.parse(await readFile(join((await runtime.snapshot()).session.directory, "omr.json"), "utf8"));
        assert.equal(meta.offline, true);
      } finally { await runtime.close(); }
    });
  });

  it("honours a saved offline setting on the next start and lets OMR_OFFLINE=0 override it", async () => {
    await scratch(async (root) => {
      await mkdir(join(root, "rea"), { recursive: true });
      await writeFile(join(root, "rea", "omr-model.json"), JSON.stringify({ offline: true }));
      const saved = await runtimeFor(root);
      try {
        assert.equal((await saved.snapshot()).policy.offline, true);
        assert.equal((await saved.command("/offline status")).commandResult.source, "config");
      } finally { await saved.close(); }
      const overridden = await runtimeFor(root, { env: { PATH: process.env.PATH, XDG_CONFIG_HOME: root, OMR_OFFLINE: "0" } });
      try { assert.equal((await overridden.snapshot()).policy.offline, false); } finally { await overridden.close(); }
    });
  });

  it("/doctor reports the offline summary next to the REA compatibility gate", async () => {
    await scratch(async (root) => {
      const runtime = await runtimeFor(root, { offline: true });
      try {
        const doctor = await runtime.command("/doctor json");
        assert.equal(doctor.commandResult.offline.enabled, true);
        assert.equal(doctor.commandResult.offline.source, "cli");
        assert.ok(doctor.commandResult.rea_compat);
        const net = await runtime.command("/net");
        assert.equal(net.commandResult.offline, true);
      } finally { await runtime.close(); }
    });
  });

  it("toggles /offline off from OMR_AIRGAP=1, unblocks existing client, and blocks /image URLs and /browser tabs", async () => {
    await scratch(async (root) => {
      let hits = 0;
      const server = createHttpServer((req, res) => { hits += 1; req.resume(); req.on("end", () => sse(res)); });
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const fakeRemotePort = server.address().port;
      let fetches = 0;
      const realFetch = globalThis.fetch;
      globalThis.fetch = async (url, ...rest) => {
        if (String(url).includes("example.invalid")) fetches += 1;
        return realFetch(url, ...rest);
      };
      const runtime = await createRuntime({
        cwd: root, sessionsRootDir: root,
        env: {
          PATH: process.env.PATH, XDG_CONFIG_HOME: root, OMR_AIRGAP: "1",
          OMR_PROVIDER: "custom", OMR_BASE_URL: `http://127.0.0.1:${fakeRemotePort}/v1`, OMR_MODEL: "m", OMR_API_KEY: "k",
        },
        adapters: { connectRea: async (dir) => new FakeRea(dir, { serverVersion: "7.0.0" }) },
      });
      try {
        // Non-loopback client blocked initially under stored offline config, then unblocked by `/offline off` without restart.
        await mkdir(join(root, "rea"), { recursive: true });
        await writeFile(join(root, "rea", "omr-model.json"), JSON.stringify({ offline: true }));
        const nonLoopback = await createRuntime({
          cwd: root, sessionsRootDir: root,
          env: { PATH: process.env.PATH, XDG_CONFIG_HOME: root, OMR_PROVIDER: "custom", OMR_BASE_URL: "https://api.example.invalid/v1", OMR_MODEL: "m", OMR_API_KEY: "k" },
          adapters: { connectRea: async (dir) => new FakeRea(dir, { serverVersion: "7.0.0" }) },
        });
        try {
          const blockedRun = await nonLoopback.run("hi");
          assert.notEqual(blockedRun.outcome.status, "completed");
          await nonLoopback.command("/offline off");
          assert.equal((await nonLoopback.command("/offline status")).commandResult.enabled, false);
        } finally { await nonLoopback.close(); }

        // Even under OMR_AIRGAP=1, `/image https://...` and `/browser tabs` are denied before hitting the network.
        const badImage = await runtime.command("/image https://example.invalid/a.png");
        assert.notEqual(badImage.outcome.status, "completed");
        const badTabs = await runtime.command("/browser tabs");
        assert.notEqual(badTabs.outcome.status, "completed");
        assert.equal(fetches, 0);

        // Switching `/offline off` clears OMR_AIRGAP=1 too so the environment flips off cleanly.
        const off = await runtime.command("/offline off");
        assert.equal(off.commandResult.enabled, false);
        assert.equal((await runtime.command("/offline status")).commandResult.enabled, false);
        const run = await runtime.run("hi");
        assert.equal(run.outcome.status, "completed");
        assert.equal(hits, 1);
      } finally {
        globalThis.fetch = realFetch;
        await runtime.close();
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
    });
  });

  it("runUpdate honours saved offline:true in omr-model.json even without env flags", async () => {
    await scratch(async (root) => {
      await mkdir(join(root, "rea"), { recursive: true });
      await writeFile(join(root, "rea", "omr-model.json"), JSON.stringify({ offline: true }));
      let requests = 0;
      const registry = createHttpServer((req, res) => { requests += 1; res.end("{}"); });
      await new Promise((resolve) => registry.listen(0, "127.0.0.1", resolve));
      let err = "";
      const origErr = process.stderr.write.bind(process.stderr);
      process.stderr.write = (chunk) => { err += String(chunk); return true; };
      try {
        const code = await runUpdate(
          { PATH: process.env.PATH, XDG_CONFIG_HOME: root, npm_config_registry: `http://127.0.0.1:${registry.address().port}/` },
          undefined,
          { checkOnly: true },
        );
        assert.equal(code, 1);
        assert.equal(requests, 0);
        assert.match(err, /Offline\/air-gap mode is on/);
      } finally {
        process.stderr.write = origErr;
        registry.close();
      }
    });
  });
});
