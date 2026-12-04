import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createTheme, stripAnsi, visibleWidth } from "../dist/ansi.js";
import { InvalidModeArgumentError, parseArgs } from "../dist/args.js";
import { ReaBroker } from "../dist/broker.js";
import { COMMANDS } from "../dist/commands.js";
import { I18n } from "../dist/i18n/index.js";
import { PlanStore, computePlanDigest } from "../dist/plan.js";
import { SessionPolicy } from "../dist/policy.js";
import { runOmr } from "../dist/runtime.js";
import {
  buildBwrapInvocation,
  buildContainerInvocation,
  probeSandboxBackends,
  resetSandboxProbeCache,
  runInSandbox,
  safeTargetBasename,
} from "../dist/sandbox.js";
import { readOmrMeta } from "../dist/session.js";
import { createReadOnlySubagentBroker } from "../dist/subagent.js";
import { computeTargetSha256, shortDigest } from "../dist/target.js";
import { FakeModel, FakeRea } from "../dist/testing/fakes.js";
import { TerminalUi } from "../dist/tui.js";
import { useModelCatalogFixtures } from "./fixtures/model-catalogs.mjs";

useModelCatalogFixtures();

const makeExtraReaTools = () => [
  {
    name: "capture_process_scenario",
    description: "Run and trace a process on the host.",
    readOnly: false,
  },
  {
    name: "start_gdb_session",
    description: "Launch a host GDB debug session.",
    readOnly: false,
  },
  {
    name: "instrument_with_frida",
    description: "Attach Frida script to a live host process.",
    readOnly: false,
  },
  {
    name: "extract_artifact",
    description: "Extract artifact contents to disk.",
    readOnly: false,
  },
  {
    name: "camofox_create_tab",
    description: "Open a new Camoufox browser tab.",
    readOnly: false,
  },
  {
    name: "binary_session",
    description: "Inspect active binary session metadata.",
    readOnly: true,
  },
];

const baseEnv = (root, overrides = {}) => ({
  OPENAI_API_KEY: "sk-test-fake-key",
  OMR_MODEL: "gpt-4.1",
  OMR_SKIP_SETUP: "1",
  OMR_NO_UPDATE_CHECK: "1",
  XDG_CONFIG_HOME: join(root, "config"),
  CAMOFOX_BASE_URL: "http://127.0.0.1:1",
  OMR_TOR_PROXY: "socks5h://127.0.0.1:1",
  ...overrides,
});

const parseJsonlEvents = (stdout) =>
  stdout
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));

test("computeTargetSha256, shortDigest, and target digest propagation across runtime telemetry", async () => {
  const root = await mkdtemp(join(tmpdir(), "omr-target-digest-"));
  try {
    const samplePath = join(root, "sample.elf");
    const content = Buffer.from("\x7fELFhello-omr-target-digest");
    await writeFile(samplePath, content);
    const expectedSha = createHash("sha256").update(content).digest("hex");

    assert.equal(await computeTargetSha256(samplePath), expectedSha);
    assert.equal(shortDigest(expectedSha, 12), `${expectedSha.slice(0, 12)}…`);
    assert.equal(shortDigest(null), null);
    assert.equal(await computeTargetSha256(root), null);
    assert.equal(await computeTargetSha256(join(root, "missing.elf")), null);
    assert.equal(await computeTargetSha256(samplePath, { maxBytes: 4 }), null);

    const out = [];
    const err = [];
    const code = await runOmr(parseArgs(["node", "omr", "--json", "--no-model", samplePath, "/status"]), {
      cwd: root,
      env: baseEnv(root),
      sessionsRootDir: join(root, "sessions"),
      connectRea: async (sessionDir) => new FakeRea(sessionDir, { extraTools: makeExtraReaTools() }),
      writeStdout: (text) => out.push(text),
      writeStderr: (text) => err.push(text),
    });
    assert.equal(code, 0, err.join(""));

    const events = parseJsonlEvents(out.join(""));
    const startEvt = events.find((e) => e.type === "session.start");
    assert.equal(startEvt?.target, samplePath);
    assert.equal(startEvt?.target_sha256, expectedSha);
    assert.equal(startEvt?.mode, "normal");
    assert.equal(startEvt?.policy?.network, "host");
    assert.equal(startEvt?.policy?.read_only, false);

    const statusEvt = events.find((e) => e.type === "command.result" && e.command === "status");
    assert.equal(statusEvt?.payload?.target_sha256, expectedSha);
    assert.equal(statusEvt?.payload?.mode, "normal");

    const meta = await readOmrMeta(startEvt.session_dir);
    assert.equal(meta.targetSha256, expectedSha);
    assert.equal(meta.mode, "normal");

    // /doctor json includes binding.target_sha256 and isolation
    const docOut = [];
    const docErr = [];
    const docCode = await runOmr(parseArgs(["node", "omr", "--no-model", samplePath, "/doctor json"]), {
      cwd: root,
      env: baseEnv(root),
      sessionsRootDir: join(root, "sessions"),
      connectRea: async (sessionDir) => new FakeRea(sessionDir, { extraTools: makeExtraReaTools() }),
      writeStdout: (text) => docOut.push(text),
      writeStderr: (text) => docErr.push(text),
    });
    assert.equal(docCode, 0, docErr.join(""));
    const docRaw = docOut.join("");
    const doctorJson = JSON.parse(docRaw.slice(docRaw.indexOf("{"), docRaw.lastIndexOf("}") + 1));
    assert.equal(doctorJson.binding.target_sha256, expectedSha);
    assert.equal(doctorJson.isolation.mode, "normal");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("CLI parseArgs supports --mode and --sandbox-backend with defaults and strict validation", () => {
  const def = parseArgs(["node", "omr"]);
  assert.equal(def.mode, "normal");
  assert.equal(def.modeExplicit, false);
  assert.equal(def.sandboxBackend, "auto");

  const planArgs = parseArgs(["node", "omr", "--mode", "plan", "/status"]);
  assert.equal(planArgs.mode, "plan");
  assert.equal(planArgs.modeExplicit, true);
  assert.equal(planArgs.command, "/status");

  const eqSandbox = parseArgs(["node", "omr", "--mode=sandbox", "--sandbox-backend=docker", "bin.elf"]);
  assert.equal(eqSandbox.mode, "sandbox");
  assert.equal(eqSandbox.modeExplicit, true);
  assert.equal(eqSandbox.sandboxBackend, "docker");
  assert.equal(eqSandbox.target, "bin.elf");

  for (const backend of ["auto", "bwrap", "docker", "podman"]) {
    assert.equal(parseArgs(["node", "omr", "--sandbox-backend", backend]).sandboxBackend, backend);
  }

  assert.throws(() => parseArgs(["node", "omr", "--mode", "turbo"]), InvalidModeArgumentError);
  assert.throws(() => parseArgs(["node", "omr", "--mode="]), InvalidModeArgumentError);
  assert.throws(() => parseArgs(["node", "omr", "--sandbox-backend", "lxc"]), InvalidModeArgumentError);
});

test("normal mode preserves unrestricted host defaults (tools, shell, and REA calls)", async () => {
  const root = await mkdtemp(join(tmpdir(), "omr-normal-mode-"));
  try {
    const samplePath = join(root, "sample.bin");
    await writeFile(samplePath, "test-normal");

    let calledExtract = false;
    const out = [];
    const err = [];
    const code = await runOmr(parseArgs(["node", "omr", "--json", "--no-model", samplePath, "/call extract_artifact {}"]), {
      cwd: root,
      env: baseEnv(root),
      sessionsRootDir: join(root, "sessions"),
      connectRea: async (sessionDir) =>
        new FakeRea(sessionDir, {
          extraTools: makeExtraReaTools(),
          handlers: {
            extract_artifact: async () => {
              calledExtract = true;
              return { extracted: true };
            },
          },
        }),
      writeStdout: (text) => out.push(text),
      writeStderr: (text) => err.push(text),
    });
    assert.equal(code, 0, err.join(""));
    assert.equal(calledExtract, true);

    const bangOut = [];
    const bangCode = await runOmr(
      { ...parseArgs(["node", "omr", "--json", "--no-model"]), command: "!echo unrestricted-ok" },
      {
        cwd: root,
        env: baseEnv(root),
        sessionsRootDir: join(root, "sessions"),
        connectRea: async (sessionDir) => new FakeRea(sessionDir),
        writeStdout: (text) => bangOut.push(text),
        writeStderr: () => {},
      },
    );
    assert.equal(bangCode, 0);
    const bangEvents = parseJsonlEvents(bangOut.join(""));
    const bangCmd = bangEvents.find((e) => e.type === "command.result" && e.command === "!");
    assert.match(bangCmd?.payload?.stdout ?? "", /unrestricted-ok/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("plan mode enforces read-only policy across broker, slash commands, screenshots, images, and subagents", async () => {
  const root = await mkdtemp(join(tmpdir(), "omr-plan-enforced-"));
  try {
    const targetPath = join(root, "target.elf");
    await writeFile(targetPath, "\x7fELFplan-binary");
    const imgPath = join(root, "screen.png");
    await writeFile(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    // 1) Direct policy & ReaBroker checks + subagent non-widening guarantee
    const policy = new SessionPolicy("plan");
    const fakeRea = new FakeRea(root, {
      extraTools: makeExtraReaTools(),
      handlers: {
        binary_session: async () => ({
          open: true,
          tool_availability: {
            groups: [
              { names: ["inspect_binary_layout", "search_strings"], effects: ["idempotent"] },
              { names: ["capture_process_scenario"], effects: ["executesForeignCode", "launchesProcess"] },
              { names: ["extract_artifact"], effects: ["writesFilesystem"] },
            ],
          },
        }),
      },
    });
    const sessionSnap = await fakeRea.call("binary_session", { detail: "complete" });
    policy.ingestToolAvailability(sessionSnap.payload);

    const broker = new ReaBroker(fakeRea, {
      policy,
      currentTarget: () => targetPath,
    });
    const exposedNames = new Set(broker.definitions().map((d) => d.function.name));
    assert.equal(exposedNames.has("search_strings"), true);
    assert.equal(exposedNames.has("inspect_binary_layout"), true);
    assert.equal(exposedNames.has("capture_process_scenario"), false);
    assert.equal(exposedNames.has("start_gdb_session"), false);
    assert.equal(exposedNames.has("extract_artifact"), false);
    assert.equal(exposedNames.has("omr_run"), false);

    for (const [toolName, args] of [
      ["capture_process_scenario", {}],
      ["start_gdb_session", {}],
      ["extract_artifact", {}],
      ["rea_call", { name: "extract_artifact", arguments: {} }],
      ["rea_call", { name: "rea_call", arguments: { name: "search_strings", arguments: {} } }],
      ["rea_call", { name: "omr_run", arguments: { code: "print(1)" } }],
      ["rea_call", { name: "omr_view_image", arguments: { source: "https://example.com/a.png" } }],
      ["omr_run", { code: "echo nope" }],
      ["omr_screenshot", { mode: "desktop" }],
      ["omr_view_image", { source: "https://example.com/a.png" }],
    ]) {
      const outcome = await broker.dispatch(toolName, args);
      assert.equal(outcome.isError, true, `${toolName} must fail in plan mode`);
      assert.match(outcome.text, /\[policy denied/);
    }
    assert.equal(fakeRea.calls.some((c) => c.name === "capture_process_scenario" || c.name === "start_gdb_session" || c.name === "extract_artifact"), false);

    // Policy decision unit checks: local image OK, binary screenshot OK, browser mutation blocked
    assert.equal(policy.checkBrokerCall("omr_view_image", { path: imgPath }).allowed, true);
    assert.equal(policy.checkBrokerCall("omr_screenshot", { mode: "binary" }).allowed, true);
    assert.equal(policy.checkBrokerCall("omr_screenshot", { mode: "adb" }).allowed, false);
    assert.equal(policy.checkBrokerCall("omr_browser", { action: "open", url: "https://x" }, { backend: "browser" }).allowed, false);
    assert.equal(policy.checkBrokerCall("omr_browser", { action: "status" }, { backend: "browser" }).allowed, true);
    assert.equal(policy.checkBrokerCall("camofox_create_tab", {}, { backend: "browser" }).allowed, false);
    assert.equal(policy.checkLocalTool("omr_forge", { action: "register" }, false).allowed, false);
    assert.equal(policy.checkLocalTool("omr_recipe", { action: "run", recipe: "javascript" }, false).allowed, false);
    assert.equal(policy.checkLocalTool("omr_sandbox_exec", { command: "id" }, false).allowed, false);

    // Subagent broker inherits plan restriction and cannot invoke omr_run
    const childBroker = createReadOnlySubagentBroker(broker);
    const childDefs = new Set(childBroker.definitions().map((d) => d.function.name));
    assert.equal(childDefs.has("omr_run"), false);
    const childRun = await childBroker.dispatch("omr_run", { code: "echo sub" });
    assert.equal(childRun.isError, true);

    // 2) CLI slash command entrypoints blocked under --mode plan
    for (const cmd of [
      "!echo host-shell-blocked",
      "!!echo bang-attach-blocked",
      "/call extract_artifact {}",
      "/state update 1 {\"goal\":\"mut\"}",
      "/recipe run javascript {\"input_path\":\"/tmp\"}",
      "/forge register {} \"echo hi\"",
      "/browser open https://example.com",
      "/screenshot desktop",
    ]) {
      const cliOut = [];
      const cliErr = [];
      const launchOpts = cmd.startsWith("!")
        ? { ...parseArgs(["node", "omr", "--json", "--no-model", "--mode", "plan", targetPath]), command: cmd }
        : parseArgs(["node", "omr", "--json", "--no-model", "--mode", "plan", targetPath, cmd]);
      const cliCode = await runOmr(launchOpts, {
        cwd: root,
        env: baseEnv(root),
        sessionsRootDir: join(root, "sessions"),
        connectRea: async (sessionDir) => new FakeRea(sessionDir, { extraTools: makeExtraReaTools() }),
        writeStdout: (text) => cliOut.push(text),
        writeStderr: (text) => cliErr.push(text),
      });
      assert.equal(cliCode, 1, `Command "${cmd}" must fail in plan mode`);
      const events = parseJsonlEvents(cliOut.join(""));
      const errEvt = events.find((e) => e.type === "error");
      assert.ok(errEvt, `Expected error JSONL event for "${cmd}"`);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("omr_plan persists durable plan.json + plan.md, approves into target mode, and invalidates on drift", async () => {
  const root = await mkdtemp(join(tmpdir(), "omr-plan-store-"));
  try {
    const targetPath = join(root, "target.elf");
    const v1 = Buffer.from("\x7fELF-plan-v1");
    await writeFile(targetPath, v1);
    const targetShaV1 = await computeTargetSha256(targetPath);

    const store = new PlanStore(root);
    const saved = await store.set(
      {
        goal: "Recover AES key schedule cleanly",
        approach: "Static XREFs first, then verify decryptor inside OS sandbox",
        recommended_mode: "sandbox",
        evidence_refs: ["ev_" + "a".repeat(64)],
        steps: [
          {
            id: "step-1",
            title: "Locate key schedule",
            objective: "Trace callers of aes_init",
            tools: ["trace_call_path", "procedure_pseudo_code"],
            expected_output: "Key length and round count",
            side_effects: [],
          },
        ],
        risks_and_allowances: ["Untrusted target must stay isolated inside sandbox"],
        stop_criteria: ["Approved key schedule verified against sample block"],
      },
      { target: targetPath, targetSha256: targetShaV1 },
    );
    assert.equal(saved.schema, "omr-plan/v1");
    assert.equal(saved.revision, 1);
    assert.equal(saved.approval, null);
    assert.match(saved.plan_sha256, /^[0-9a-f]{64}$/);
    const mdContent = await readFile(store.mdPath, "utf8");
    assert.match(mdContent, /Recover AES key schedule cleanly/);
    assert.match(mdContent, new RegExp(saved.plan_sha256));
    assert.equal(store.approvalStatus(targetPath, targetShaV1).status, "draft");

    // Same digest on canonical JSON recomputation
    assert.equal(computePlanDigest(saved), saved.plan_sha256);

    const approved = await store.approve("sandbox", { target: targetPath, targetSha256: targetShaV1 });
    assert.equal(approved.approval?.approved_digest, saved.plan_sha256);
    assert.equal(approved.approval?.target_mode, "sandbox");
    assert.equal(store.approvalStatus(targetPath, targetShaV1).status, "approved");

    // Target byte drift invalidates approval & rejects re-approval
    const v2 = Buffer.from("\x7fELF-plan-v2-modified");
    await writeFile(targetPath, v2);
    const targetShaV2 = await computeTargetSha256(targetPath);
    const driftedTarget = store.approvalStatus(targetPath, targetShaV2);
    assert.equal(driftedTarget.status, "drifted");
    await assert.rejects(() => store.approve("normal", { target: targetPath, targetSha256: targetShaV2 }));

    // Out-of-band plan edit drift invalidates approval
    const rawDisk = JSON.parse(await readFile(store.jsonPath, "utf8"));
    rawDisk.goal = "Tampered goal out-of-band";
    await writeFile(store.jsonPath, JSON.stringify(rawDisk, null, 2));
    const reloaded = new PlanStore(root);
    assert.equal(reloaded.approvalStatus(targetPath, targetShaV1).status, "none");
    await reloaded.initialize();
    assert.equal(reloaded.approvalStatus(targetPath, targetShaV1).status, "drifted");
    await assert.rejects(() => reloaded.approve("normal", { target: targetPath, targetSha256: targetShaV1 }));

    // Model E2E turn: omr_plan set in --mode plan -> /plan show -> /plan approve -> mode becomes sandbox
    await writeFile(targetPath, v1);
    const modelOut = [];
    const modelErr = [];
    const code = await runOmr(
      parseArgs(["node", "omr", "--json", "--mode", "plan", targetPath, "draft a quick plan"]),
      {
        cwd: root,
        env: baseEnv(root, { OMR_SANDBOX_DISABLE: "1" }),
        sessionsRootDir: join(root, "sessions"),
        connectRea: async (sessionDir) => new FakeRea(sessionDir, { extraTools: makeExtraReaTools() }),
        createModelClient: () =>
          new FakeModel((_msgs, _tools, step) => {
            if (step === 0) {
              return {
                toolCalls: [
                  {
                    id: "call_plan",
                    name: "omr_plan",
                    arguments: {
                      action: "set",
                      goal: "Inspect gate and test candidate in sandbox",
                      approach: "Static string lookup + sandbox test",
                      recommended_mode: "sandbox",
                      evidence_refs: ["ev_" + "b".repeat(64)],
                      steps: [
                        {
                          id: "step-1",
                          title: "Static string scan",
                          objective: "Find license checks",
                          tools: ["search_strings"],
                          expected_output: "Comparison address",
                          side_effects: [],
                        },
                      ],
                    },
                  },
                ],
              };
            }
            return { content: "Plan drafted and saved. Run /plan approve to execute." };
          }),
        writeStdout: (text) => modelOut.push(text),
        writeStderr: (text) => modelErr.push(text),
      },
    );
    assert.equal(code, 0, modelErr.join(""));
    const events = parseJsonlEvents(modelOut.join(""));
    const startEvt = events.find((e) => e.type === "session.start");
    const sessionId = startEvt.session_dir.split("/").pop();

    // Resume into same session and approve + inspect + clear
    const showOut = [];
    const showCode = await runOmr(
      parseArgs(["node", "omr", "--json", "--no-model", "--resume", sessionId, "/plan show"]),
      {
        cwd: root,
        env: baseEnv(root),
        sessionsRootDir: join(root, "sessions"),
        connectRea: async (sessionDir) => new FakeRea(sessionDir, { extraTools: makeExtraReaTools() }),
        writeStdout: (text) => showOut.push(text),
        writeStderr: () => {},
      },
    );
    assert.equal(showCode, 0);
    const showEvt = parseJsonlEvents(showOut.join("")).find((e) => e.type === "command.result" && e.command === "plan");
    assert.equal(showEvt?.payload?.status, "draft");
    assert.match(showEvt?.payload?.plan?.goal ?? "", /Inspect gate/);

    // Approve plan (switches to recommended_mode=sandbox)
    resetSandboxProbeCache();
    const approveOut = [];
    const approveCode = await runOmr(
      parseArgs(["node", "omr", "--json", "--no-model", "--resume", sessionId, "/plan approve"]),
      {
        cwd: root,
        env: baseEnv(root, { OMR_SANDBOX_DISABLE: "1" }),
        sessionsRootDir: join(root, "sessions"),
        connectRea: async (sessionDir) => new FakeRea(sessionDir, { extraTools: makeExtraReaTools() }),
        writeStdout: (text) => approveOut.push(text),
        writeStderr: () => {},
      },
    );
    assert.equal(approveCode, 0);
    const appEvents = parseJsonlEvents(approveOut.join(""));
    const appEvt = appEvents.find((e) => e.type === "command.result" && e.command === "plan");
    assert.equal(appEvt?.payload?.approved, true);
    assert.equal(appEvt?.payload?.mode, "sandbox");

    const resumedSessionDir = appEvents.find((e) => e.type === "session.end")?.session_dir;
    assert.ok(resumedSessionDir);
    assert.equal((await readOmrMeta(resumedSessionDir)).mode, "sandbox");

    // /plan clear removes plan
    const clearOut = [];
    const clearCode = await runOmr(
      parseArgs(["node", "omr", "--json", "--no-model", "--resume", sessionId, "/plan clear"]),
      {
        cwd: root,
        env: baseEnv(root),
        sessionsRootDir: join(root, "sessions"),
        connectRea: async (sessionDir) => new FakeRea(sessionDir, { extraTools: makeExtraReaTools() }),
        writeStdout: (text) => clearOut.push(text),
        writeStderr: () => {},
      },
    );
    assert.equal(clearCode, 0);
    const clearEvents = parseJsonlEvents(clearOut.join(""));
    const clearedSessionDir = clearEvents.find((e) => e.type === "session.end").session_dir;
    assert.equal(new PlanStore(clearedSessionDir).approvalStatus(targetPath, targetShaV1).status, "none");
  } finally {
    resetSandboxProbeCache();
    await rm(root, { recursive: true, force: true });
  }
});

test("sandbox argv builders, fail-closed policy enforcement, host dynamic REA blocking, and live bwrap isolation", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "omr-sandbox-suite-"));
  try {
    // 1) Pure argv builder verification
    const bwrapArgs = buildBwrapInvocation({
      workDir: "/tmp/sess/sandbox-work",
      scriptsDir: "/tmp/sess/scripts",
      targetPath: "/tmp/evil target (1).bin",
      innerArgv: ["/opt/node/bin/node", "/scripts/test.mjs"],
      extraNodeBinary: "/opt/node/bin/node",
    });
    assert.equal(safeTargetBasename("/tmp/evil target (1).bin"), "target.bin");
    assert.ok(bwrapArgs.includes("--unshare-all"));
    assert.ok(bwrapArgs.includes("--die-with-parent"));
    assert.ok(bwrapArgs.includes("--new-session"));
    const capIdx = bwrapArgs.indexOf("--cap-drop");
    assert.notEqual(capIdx, -1);
    assert.equal(bwrapArgs[capIdx + 1], "ALL");
    assert.ok(bwrapArgs.includes("--clearenv"));
    assert.ok(bwrapArgs.includes("/target/target.bin"));
    assert.ok(bwrapArgs.includes("/opt/omr/bin/node"));
    assert.equal(bwrapArgs[bwrapArgs.indexOf("--") + 1], "/opt/omr/bin/node");

    const dockerArgs = buildContainerInvocation({
      cli: "docker",
      image: "debian:bookworm-slim",
      workDir: "/tmp/sess/sandbox-work",
      targetPath: "/tmp/sample.elf",
      innerArgv: ["/bin/sh", "-c", "id"],
      uid: 1000,
      gid: 1000,
    });
    assert.ok(dockerArgs.includes("--network=none"));
    assert.ok(dockerArgs.includes("--cap-drop=ALL"));
    assert.ok(dockerArgs.includes("--security-opt=no-new-privileges:true"));
    assert.ok(dockerArgs.includes("--read-only"));
    assert.ok(dockerArgs.includes("--pids-limit=128"));
    assert.ok(dockerArgs.includes("--memory=512m"));
    assert.ok(dockerArgs.includes("--cpus=1"));
    assert.ok(dockerArgs.includes("/tmp/sample.elf:/target/sample.elf:ro"));
    assert.ok(dockerArgs.includes("/tmp/sess/sandbox-work:/work:rw"));

    // 2) Fail-closed under OMR_SANDBOX_DISABLE=1 (never falls back to host)
    resetSandboxProbeCache();
    const disabledEnv = { ...baseEnv(root), OMR_SANDBOX_DISABLE: "1" };
    const disabledProbe = await probeSandboxBackends("auto", disabledEnv);
    assert.equal(disabledProbe.active, null);
    assert.equal(disabledProbe.failClosed, true);

    const failRes = await runInSandbox({
      sessionDir: root,
      command: "echo should-never-run",
      env: disabledEnv,
    });
    assert.equal(failRes.ok, false);
    if (!failRes.ok) {
      assert.match(failRes.error, /fail-closed/i);
    }

    // Fail-closed CLI check for ! shell and broker checks under sandbox mode
    const failBangOut = [];
    const failBangErr = [];
    const failBangCode = await runOmr(
      { ...parseArgs(["node", "omr", "--json", "--no-model", "--mode", "sandbox"]), command: "!echo host-escape" },
      {
        cwd: root,
        env: disabledEnv,
        sessionsRootDir: join(root, "sessions"),
        connectRea: async (sessionDir) => new FakeRea(sessionDir, { extraTools: makeExtraReaTools() }),
        writeStdout: (text) => failBangOut.push(text),
        writeStderr: (text) => failBangErr.push(text),
      },
    );
    assert.equal(failBangCode, 1);
    const failEvents = parseJsonlEvents(failBangOut.join(""));
    assert.match(failEvents.find((e) => e.type === "error")?.message ?? "", /fail-closed/i);

    // 3) Sandbox mode blocks host dynamic REA tools, network=true scripts, and remote view_image,
    // while allowing static REA inspection tools AND keeping /sandbox workflow intact.
    const sboxPolicy = new SessionPolicy("sandbox");
    const fakeRea = new FakeRea(root, { extraTools: makeExtraReaTools() });
    const sboxBroker = new ReaBroker(fakeRea, { policy: sboxPolicy });
    await sboxPolicy.refreshSandboxProbe(disabledEnv);

    assert.equal(sboxPolicy.checkReaTool("inspect_binary_layout", true).allowed, true);
    assert.equal(sboxPolicy.checkReaTool("search_strings", true).allowed, true);
    assert.equal(sboxPolicy.checkScriptRun({ code: "print(1)", network: true }).allowed, false);
    assert.equal(sboxPolicy.checkLocalTool("omr_sandbox_exec", { command: "id" }, false).allowed, false);
    for (const [dynTool, expectedCode] of [
      ["capture_process_scenario", "sandbox_host_exec_blocked"],
      ["start_gdb_session", "sandbox_host_exec_blocked"],
      ["instrument_with_frida", "sandbox_host_exec_blocked"],
      ["camofox_create_tab", "sandbox_no_network"],
    ]) {
      const res = await sboxBroker.dispatch(dynTool, {});
      assert.equal(res.isError, true);
      assert.match(res.text, new RegExp(`\\[policy denied \\(${expectedCode}\\)`));
    }
    const imgUrlRes = await sboxBroker.dispatch("omr_view_image", { source: "https://example.com/evil.png" });
    assert.equal(imgUrlRes.isError, true);
    assert.match(imgUrlRes.text, /sandbox_no_network/);

    // 4) Live OS bwrap isolation test (skip gracefully only if host lacks unprivileged userns/bwrap)
    resetSandboxProbeCache();
    const hostHome = join(root, "real-host-home");
    const targetFile = join(root, "untrusted.sh");
    await writeFile(targetFile, "#!/bin/sh\necho untrusted-target\n", { mode: 0o755 });
    const liveEnv = {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: hostHome,
      OPENAI_API_KEY: "sk-must-not-leak-into-sandbox",
      TEST_SECRET_TOKEN: "top-secret-value-xyz",
    };
    const bwrapProbe = await probeSandboxBackends("bwrap", liveEnv);
    if (!bwrapProbe.active) {
      t.diagnostic(`Skipping live bwrap test: ${bwrapProbe.backends.map((b) => b.reason).join("; ")}`);
      return;
    }

    await t.test("live bwrap isolates env/home/network, enforces :ro target, and tracks /work changes", async () => {
      const outcome = await runInSandbox({
        sessionDir: join(root, "live-bwrap-session"),
        targetPath: targetFile,
        backend: "bwrap",
        env: liveEnv,
        command: [
          "echo HOME=$HOME",
          "echo OMR_SANDBOX=$OMR_SANDBOX",
          "echo TARGET=$OMR_TARGET",
          "echo SECRET=${OPENAI_API_KEY:-UNSET}:${TEST_SECRET_TOKEN:-UNSET}",
          `(ls -la "${hostHome}" >/dev/null 2>&1 && echo HOSTHOME=VISIBLE || echo HOSTHOME=HIDDEN)`,
          `(echo pwn >> "$OMR_TARGET" 2>/dev/null && echo TARGET_RW=YES || echo TARGET_RO=YES)`,
          "echo payload-from-sandbox > /work/dropped.bin",
        ].join("\n"),
      });
      assert.equal(outcome.ok, true, outcome.ok ? "" : outcome.error);
      if (outcome.ok) {
        assert.equal(outcome.backend, "bwrap");
        assert.equal(outcome.exitCode, 0, outcome.stderr);
        assert.equal(outcome.guarantees.network, "none");
        assert.equal(outcome.guarantees.hostHomeVisible, false);
        assert.equal(outcome.guarantees.targetReadOnly, true);
        assert.equal(outcome.guarantees.capabilities, "none");
        assert.match(outcome.stdout, /HOME=\/home\/sandbox/);
        assert.match(outcome.stdout, /OMR_SANDBOX=1/);
        assert.match(outcome.stdout, /TARGET=\/target\/untrusted\.sh/);
        assert.match(outcome.stdout, /SECRET=UNSET:UNSET/);
        assert.doesNotMatch(outcome.stdout, /sk-must-not-leak-into-sandbox|top-secret-value-xyz/);
        assert.match(outcome.stdout, /HOSTHOME=HIDDEN/);
        assert.match(outcome.stdout, /TARGET_RO=YES/);

        assert.equal(outcome.workChanges.length, 1);
        assert.equal(outcome.workChanges[0].path, "dropped.bin");
        assert.equal(outcome.workChanges[0].status, "created");
        assert.equal(
          outcome.workChanges[0].sha256,
          createHash("sha256").update("payload-from-sandbox\n").digest("hex"),
        );
      }

      // Verify --unshare-all network isolation AND /opt/omr/bin/node extra bind for non-/usr node binaries
      const netCheck = await runInSandbox({
        sessionDir: join(root, "live-bwrap-session"),
        targetPath: targetFile,
        backend: "bwrap",
        env: liveEnv,
        argv: [
          process.execPath,
          "-e",
          'import("node:net").then(({ default: net }) => { const s = net.connect(53, "1.1.1.1"); s.on("error", (e) => { console.log("NET_ERR=" + e.code); process.exit(0); }); setTimeout(() => { console.log("NET_ERR=TIMEOUT"); process.exit(0); }, 500); })',
        ],
      });
      assert.equal(netCheck.ok, true, netCheck.ok ? "" : netCheck.error);
      if (netCheck.ok) {
        assert.equal(netCheck.exitCode, 0, netCheck.stderr);
        assert.match(netCheck.stdout, /NET_ERR=ENETUNREACH|NET_ERR=EACCES|NET_ERR=EPERM/);
      }

      // Live E2E CLI check: ! command in --mode sandbox runs inside bwrap & emits sandbox_backend
      const cliOut = [];
      const cliErr = [];
      const cliCode = await runOmr(
        {
          ...parseArgs(["node", "omr", "--json", "--no-model", "--mode", "sandbox", "--sandbox-backend", "bwrap", targetFile]),
          command: "!echo $HOME:$OMR_SANDBOX:$OMR_TARGET",
        },
        {
          cwd: root,
          env: { ...baseEnv(root), ...liveEnv },
          sessionsRootDir: join(root, "sessions"),
          connectRea: async (sessionDir) => new FakeRea(sessionDir, { extraTools: makeExtraReaTools() }),
          writeStdout: (text) => cliOut.push(text),
          writeStderr: (text) => cliErr.push(text),
        },
      );
      assert.equal(cliCode, 0, cliErr.join(""));
      const bangRes = parseJsonlEvents(cliOut.join("")).find((e) => e.type === "command.result" && e.command === "!");
      assert.equal(bangRes?.payload?.sandbox, true);
      assert.equal(bangRes?.payload?.sandbox_backend, "bwrap");
      assert.match(bangRes?.payload?.stdout ?? "", /\/home\/sandbox:1:\/target\/untrusted\.sh/);
    });
  } finally {
    resetSandboxProbeCache();
    await rm(root, { recursive: true, force: true });
  }
});

test("fork and resume preserve execution mode, sandbox preference, target_sha256, and plan files (with explicit --mode override on resume)", async () => {
  const root = await mkdtemp(join(tmpdir(), "omr-fork-resume-mode-"));
  try {
    const targetPath = join(root, "sample.elf");
    await writeFile(targetPath, "\x7fELF-fork-test");
    const targetSha = await computeTargetSha256(targetPath);

    // 1) Initial session in --mode plan with saved plan
    const initOut = [];
    const initCode = await runOmr(
      parseArgs(["node", "omr", "--mode", "plan", "--sandbox-backend", "bwrap", targetPath, "create plan"]),
      {
        cwd: root,
        env: baseEnv(root),
        sessionsRootDir: join(root, "sessions"),
        connectRea: async (sessionDir) => new FakeRea(sessionDir, { extraTools: makeExtraReaTools() }),
        createModelClient: () =>
          new FakeModel((_m, _t, step) =>
            step === 0
              ? {
                  toolCalls: [
                    {
                      id: "p1",
                      name: "omr_plan",
                      arguments: {
                        action: "set",
                        goal: "Forked strategy goal",
                        approach: "Read-only inspection",
                        recommended_mode: "sandbox",
                        steps: [{ title: "Scan", objective: "List strings", tools: ["search_strings"] }],
                      },
                    },
                  ],
                }
              : { content: "Saved plan." },
          ),
        writeStdout: (text) => initOut.push(text),
        writeStderr: () => {},
      },
    );
    assert.equal(initCode, 0);

    // Discover created session via --json /status on --resume last
    const resumePlanOut = [];
    const resumePlanCode = await runOmr(
      parseArgs(["node", "omr", "--json", "--no-model", "--resume", "last", "/status"]),
      {
        cwd: root,
        env: baseEnv(root),
        sessionsRootDir: join(root, "sessions"),
        connectRea: async (sessionDir) => new FakeRea(sessionDir, { extraTools: makeExtraReaTools() }),
        writeStdout: (text) => resumePlanOut.push(text),
        writeStderr: () => {},
      },
    );
    assert.equal(resumePlanCode, 0);
    const resPlanEvents = parseJsonlEvents(resumePlanOut.join(""));
    const resPlanStatus = resPlanEvents.find((e) => e.type === "command.result" && e.command === "status");
    assert.equal(resPlanStatus?.payload?.mode, "plan");
    assert.equal(resPlanStatus?.payload?.target_sha256, targetSha);
    assert.equal(resPlanStatus?.payload?.plan?.goal, "Forked strategy goal");

    // 2) /fork carries plan.json, plan.md, mode, and target_sha256 into the branched session
    const forkOut = [];
    const forkCode = await runOmr(
      parseArgs(["node", "omr", "--json", "--no-model", "--resume", "last", "/fork branch-a"]),
      {
        cwd: root,
        env: baseEnv(root),
        sessionsRootDir: join(root, "sessions"),
        connectRea: async (sessionDir) => new FakeRea(sessionDir, { extraTools: makeExtraReaTools() }),
        writeStdout: (text) => forkOut.push(text),
        writeStderr: () => {},
      },
    );
    assert.equal(forkCode, 0);
    const forkEvents = parseJsonlEvents(forkOut.join(""));
    const forkEvt = forkEvents.find((e) => e.type === "command.result" && e.command === "fork");
    const forkedDir = forkEvt?.payload?.session_dir;
    assert.ok(forkedDir);
    const forkedMeta = await readOmrMeta(forkedDir);
    assert.equal(forkedMeta.mode, "plan");
    assert.equal(forkedMeta.sandboxBackend, "bwrap");
    assert.equal(forkedMeta.targetSha256, targetSha);
    const forkedPlan = new PlanStore(forkedDir);
    assert.equal((await forkedPlan.read())?.goal, "Forked strategy goal");
    assert.match(await readFile(forkedPlan.mdPath, "utf8"), /Forked strategy goal/);

    // 3) Explicit --mode sandbox overrides saved mode on --resume
    const overrideOut = [];
    const overrideCode = await runOmr(
      parseArgs(["node", "omr", "--json", "--no-model", "--resume", "last", "--mode", "sandbox", "/mode"]),
      {
        cwd: root,
        env: baseEnv(root, { OMR_SANDBOX_DISABLE: "1" }),
        sessionsRootDir: join(root, "sessions"),
        connectRea: async (sessionDir) => new FakeRea(sessionDir, { extraTools: makeExtraReaTools() }),
        writeStdout: (text) => overrideOut.push(text),
        writeStderr: () => {},
      },
    );
    assert.equal(overrideCode, 0);
    const ovEvents = parseJsonlEvents(overrideOut.join(""));
    const modeRes = ovEvents.find((e) => e.type === "command.result" && e.command === "mode");
    assert.equal(modeRes?.payload?.mode, "sandbox");
  } finally {
    resetSandboxProbeCache();
    await rm(root, { recursive: true, force: true });
  }
});

test("TUI renders mode pill, short target_sha256, and plan status cleanly at 120x40 and 80x24 in EN and TR", async () => {
  const sha = "a".repeat(64);
  const planDigest = "b".repeat(64);
  for (const locale of ["en", "tr"]) {
    const i18n = new I18n();
    await i18n.switchTo(locale);
    const ui = new TerminalUi({
      i18n,
      commands: COMMANDS,
      theme: createTheme({ TERM: "xterm-256color", COLORTERM: "truecolor" }),
      onSubmit: () => {},
      onInterrupt: () => {},
      onExit: () => {},
    });
    ui.setStatus({
      model: "gpt-4.1",
      modelProvider: "openai",
      effort: "medium",
      context: { tokens: 1200, window: 128000, percent: 1 },
      target: "/bins/target.elf",
      targetSha256: sha,
      magic: null,
      provider: "ghidra",
      mode: "sandbox",
      policy: {
        mode: "sandbox",
        read_only: false,
        network: "none",
        isolation_backend: "bwrap",
        isolation_active: true,
        sandbox_preference: "auto",
        sandbox_reason: null,
      },
      planStatus: { status: "approved", digest: planDigest },
      reaConnected: true,
      reaTools: 274,
      candidates: [],
      evidence: 3,
      unknowns: 1,
      unknownTotal: 2,
      unknownResolved: 1,
      journal: 5,
      tokens: 1200,
      session: "test-sess",
    });

    for (const [cols, rows] of [[120, 40], [80, 24]]) {
      const frame = ui.renderFrame(cols, rows);
      for (const line of frame.lines) {
        assert.ok(
          visibleWidth(stripAnsi(line)) <= cols,
          `Line overflow in ${locale} ${cols}x${rows}: ${stripAnsi(line)}`,
        );
      }
      const screen = frame.lines.map(stripAnsi).join("\n");
      assert.match(screen, /sandbox/i);
      assert.match(screen, /SBX:bwrap/);
      if (cols >= 120) {
        assert.match(screen, /aaaaaaaa/);
        assert.match(screen, /bwrap/);
        assert.match(screen, /approved/);
      }
    }
  }
});
