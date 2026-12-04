import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseArgs } from "../dist/args.js";
import { buildDoctorReport, redactDoctorText, redactUrl, renderDoctorReport } from "../dist/doctor.js";
import { I18n } from "../dist/i18n/index.js";
import { runOmr } from "../dist/runtime.js";
import { FakeModel, FakeRea } from "../dist/testing/fakes.js";
import { useModelCatalogFixtures } from "./fixtures/model-catalogs.mjs";

useModelCatalogFixtures();

const sampleBrowserStatus = (overrides = {}) => ({
  preferredEngine: "camofox",
  networkMode: "direct",
  proxyUrl: null,
  camofox: {
    reachable: true,
    baseUrl: "http://user:s3cr3tPass@127.0.0.1:9377/?api_key=mySecretKey",
    containerState: "running",
    ...overrides.camofox,
  },
  tor: {
    available: true,
    proxyUrl: "socks5h://toruser:torpass@127.0.0.1:9050",
    ...overrides.tor,
  },
  installed: [
    { id: "chromium", binary: "/usr/bin/chromium" },
    { id: "firefox", binary: null },
  ],
  activeLocal: null,
  camofoxRouting: {
    supported: false,
    applied: false,
    verified: false,
    managedBy: "server",
    requestedMode: "direct",
    reason: "managed by server",
  },
});

const sampleBinarySession = () => ({
  open: true,
  server_identity: {
    package: { name: "rea-agents", version: "7.0.0", root_path: "/opt/rea-agents" },
    server: { name: "rea", version: "7.0.0", command_path: "/usr/local/bin/rea" },
    negotiated_protocol_version: "2025-11-25",
    catalog: { digests: { combined_sha256: "abc123def456" } },
  },
  analysis_provider_binding: {
    provider: { id: "ghidra", name: "Ghidra Headless", version: "11.3" },
    target: "/tmp/target.elf",
  },
  analysis_provider_candidates: [
    {
      provider: { id: "ida", name: "IDA Pro", version: "9.4" },
      availability: { status: "unavailable", code: "not_configured", reason: "Set token=supersecret123 in config" },
    },
    {
      provider: { id: "ghidra", name: "Ghidra Headless", version: "11.3" },
      availability: { status: "available", code: null, reason: null },
    },
  ],
  capabilities: [
    {
      provider: { id: "rea-dotnet-static", name: "REA managed static", version: "1" },
      groups: [
        { available: true, availability_code: null, reason: null, effects: [] },
        { available: true, availability_code: null, reason: null, effects: ["readsFilesystem"] },
      ],
    },
    {
      provider: { id: "rea-artifact-graph", name: "REA artifact graph", version: "1" },
      groups: [
        { available: true, availability_code: null, reason: null, effects: ["launches_process"] },
        { available: false, availability_code: "unsupported_host", reason: "Apple asset catalogs require macOS.", effects: ["launches_process"] },
      ],
    },
    {
      provider: { id: "native-macos", name: "macOS native", version: null },
      groups: [
        { available: false, availability_code: "unsupported_host", reason: "Bearer sk-live-9999999999 secret", effects: ["launches_process"] },
      ],
    },
  ],
  tool_availability: {
    client_requirements: { missing_required: ["elicitation"] },
    groups: [
      { names: ["open_binary", "binary_overview"], surface: "official-proxy", available: false, reason: "target_required", effects: ["mutatesSession"] },
      { names: ["inspect_artifact"], surface: "artifact", available: true, reason: "available", effects: [] },
      { names: ["decompile_jeb_item"], surface: "android", available: false, reason: "jeb_missing", remediation: "Install JEB (api_key=secret999)", effects: ["launchesProcess"] },
    ],
  },
});

test("redactUrl and redactDoctorText strip credentials, tokens, and inline secrets", () => {
  assert.equal(
    redactUrl("https://alice:hunter2@api.example.com/v1?api_key=sk-123456&mode=fast#top"),
    "https://***@api.example.com/v1?api_key=***&mode=fast#top",
  );
  assert.equal(
    redactUrl("socks5h://u:p@127.0.0.1:9050"),
    "socks5h://***@127.0.0.1:9050",
  );
  const redacted = redactDoctorText(
    "Bearer tok_abc123 sk-1234567890abcdef github_pat_1234567890abcdef token=mySecret http://bob:pw@127.0.0.1:8080/?token=xyz",
  );
  assert.doesNotMatch(redacted, /tok_abc123|sk-1234567890abcdef|github_pat_1234567890abcdef|mySecret|hunter2|bob:pw|xyz/);
  assert.match(redacted, /Bearer \[REDACTED\]/);
  assert.match(redacted, /token=\[REDACTED\]/);
  assert.match(redacted, /http:\/\/\*\*\*@127\.0\.0\.1:8080\/\?token=\*\*\*/);
});

test("buildDoctorReport and renderDoctorReport aggregate providers, surfaces, and redact secrets in EN and TR", async () => {
  const report = buildDoctorReport({
    binarySessionPayload: sampleBinarySession(),
    rea: {
      serverVersion: "7.0.0",
      launcher: { source: "path", path: "/home/user/.local/bin/rea" },
      tools: () => new Array(274),
    },
    browserStatus: sampleBrowserStatus(),
    browserToolCount: 12,
    envSources: ["/home/user/.config/rea/rea-env.sh"],
    noModel: false,
    modelId: "custom:deepseek",
    modelInfo: {
      config: {
        providerId: "custom",
        model: "deepseek",
        baseUrl: "https://user:secretpw@llm.local/v1?token=rawtok",
        apiKey: "sk-super-secret-value-1234",
        reasoningEffort: "high",
      },
      file: "/tmp/omr-model.json",
      keySource: "OMR_API_KEY",
    },
    modelError: "auth failed with sk-errortoken12345",
    configPath: "/tmp/omr-model.json",
    currentTarget: "/tmp/target.elf",
  });

  assert.equal(report.schema, "omr-doctor/v1");
  assert.equal(report.redacted, true);
  assert.equal(report.rea.version, "7.0.0");
  assert.equal(report.rea.protocol_version, "2025-11-25");
  assert.equal(report.binding.provider_id, "ghidra");
  assert.equal(report.binding.provider_version, "11.3");
  assert.equal(report.binding.target_sha256, null);
  assert.equal(report.isolation.mode, "normal");
  assert.equal(report.isolation.preferred_backend, "auto");
  assert.equal(report.isolation.fail_closed, true);

  assert.deepEqual(report.native_providers.map((p) => [p.id, p.status, p.bound]), [
    ["ghidra", "available", true],
    ["ida", "unavailable", false],
  ]);
  assert.deepEqual(report.capability_providers.map((c) => [c.id, c.status, c.available_groups, c.total_groups]), [
    ["rea-dotnet-static", "available", 2, 2],
    ["rea-artifact-graph", "partial", 1, 2],
    ["native-macos", "unavailable", 0, 1],
  ]);
  assert.deepEqual(report.surfaces.map((s) => [s.surface, s.available_tools, s.target_required_tools, s.unavailable_tools]), [
    ["android", 0, 0, 1],
    ["artifact", 1, 0, 0],
    ["official-proxy", 0, 2, 0],
  ]);
  assert.deepEqual(report.missing_requirements, ["elicitation"]);

  const jsonString = JSON.stringify(report);
  assert.doesNotMatch(jsonString, /s3cr3tPass|mySecretKey|torpass|supersecret123|sk-live-9999999999|secret999|secretpw|rawtok|sk-super-secret-value-1234|sk-errortoken12345/);

  const i18n = new I18n();
  await i18n.switchTo("en");
  const enText = renderDoctorReport(report, i18n);
  assert.match(enText, /REA\s+7\.0\.0 \(path, \/home\/user\/\.local\/bin\/rea\) · MCP 2025-11-25/);
  assert.match(enText, /binding\s+ghidra v11\.3 · \/tmp\/target\.elf/);
  assert.match(enText, /native providers:/);
  assert.match(enText, /✓ ghidra\s+v11\.3 \(bound\)/);
  assert.match(enText, /✗ ida\s+v9\.4 \[not_configured\]/);
  assert.match(enText, /capability providers:/);
  assert.match(enText, /◐ rea-artifact-graph 1\/2 v1 \[unsupported_host\]/);
  assert.match(enText, /tool surfaces:/);
  assert.match(enText, /official-proxy\s+0\/2 ready · 2 need target/);
  assert.doesNotMatch(enText, /s3cr3tPass|mySecretKey|supersecret123|sk-super-secret-value-1234|sk-errortoken12345/);

  await i18n.switchTo("tr");
  const trText = renderDoctorReport(report, i18n);
  assert.match(trText, /yerel analiz sağlayıcıları:/);
  assert.match(trText, /yetenek sağlayıcıları:/);
  assert.match(trText, /araç yüzeyleri:/);
  assert.match(trText, /0\/2 hazır · 2 hedef gerekli/);
});

test("/doctor and /doctor json integrate end-to-end via runOmr", async () => {
  const tmp = await mkdtemp(join(tmpdir(), "omr-doctor-e2e-"));
  try {
    const runDoctor = async (args) => {
      const out = [];
      const err = [];
      const code = await runOmr(parseArgs(["node", "omr", ...args]), {
        cwd: tmp,
        env: {
          OPENAI_API_KEY: "sk-test-fake-key",
          OMR_MODEL: "gpt-4.1",
          XDG_CONFIG_HOME: join(tmp, "config"),
          CAMOFOX_BASE_URL: "http://127.0.0.1:1",
          OMR_TOR_PROXY: "socks5h://127.0.0.1:1",
        },
        sessionsRootDir: join(tmp, "sessions"),
        connectRea: async (sessionDir) =>
          new FakeRea(sessionDir, {
            serverVersion: "7.0.0",
            launcher: { source: "path", path: "/tmp/bin/rea" },
            handlers: {
              binary_session: async () => sampleBinarySession(),
            },
          }),
        createModelClient: () => new FakeModel([{ content: "ok" }]),
        writeStdout: (text) => out.push(text),
        writeStderr: (text) => err.push(text),
      });
      return { code, out: out.join(""), err: err.join("") };
    };

    const jsonCli = await runDoctor(["/doctor json"]);
    assert.equal(jsonCli.code, 0, jsonCli.err);
    const parsed = JSON.parse(jsonCli.out.slice(jsonCli.out.indexOf("{"), jsonCli.out.lastIndexOf("}") + 1));
    assert.equal(parsed.schema, "omr-doctor/v1");
    assert.equal(parsed.redacted, true);
    assert.equal(parsed.native_providers.length, 2);
    assert.equal(parsed.capability_providers.length, 3);
    assert.equal(parsed.surfaces.length, 3);

    const streamJson = await runDoctor(["--json", "/doctor"]);
    assert.equal(streamJson.code, 0, streamJson.err);
    const events = streamJson.out.trim().split("\n").map((line) => JSON.parse(line));
    const docEvt = events.find((e) => e.type === "command.result" && e.command === "doctor");
    assert.equal(docEvt?.payload?.schema, "omr-doctor/v1");
    assert.equal(docEvt?.payload?.binding?.provider_id, "ghidra");

    const badArg = await runDoctor(["/doctor bogus"]);
    assert.equal(badArg.code, 1);
    assert.match(badArg.err, /Usage: \/doctor \[json\]/);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
