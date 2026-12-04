import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createTheme, stripAnsi, visibleWidth } from "../dist/ansi.js";
import { parseArgs } from "../dist/args.js";
import {
  askUserResponseToElicitResult,
  askUserTool,
  elicitRequestToAskUser,
  formatAskUserOutcome,
  normalizeAskUserInput,
  promptPlainAskUser,
  validateAskUserTextValue,
} from "../dist/askUser.js";
import { ReaBroker, summarizeToolCall } from "../dist/broker.js";
import { COMMANDS } from "../dist/commands.js";
import { I18n } from "../dist/i18n/index.js";
import { SessionPolicy } from "../dist/policy.js";
import { Rea } from "../dist/rea.js";
import { runOmr } from "../dist/runtime.js";
import { createRuntime } from "../dist/sdk.js";
import { createReadOnlySubagentBroker } from "../dist/subagent.js";
import { FakeModel, FakeRea } from "../dist/testing/fakes.js";
import { TerminalUi } from "../dist/tui.js";
import { QuestionModalController } from "../dist/tuiQuestionModal.js";
import { useModelCatalogFixtures } from "./fixtures/model-catalogs.mjs";

useModelCatalogFixtures();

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

test("normalizeAskUserInput, validation, tool summary, and formatAskUserOutcome contracts", () => {
  const normalized = normalizeAskUserInput({
    title: "Select Execution Path",
    context: "Binary contains suspicious packed stub.",
    questions: [
      {
        header: "Strategy",
        question: "How should we proceed?",
        options: [
          {
            id: "sandbox",
            label: "Run inside OS sandbox (Recommended)",
            description: "Zero network, hidden host home, read-only target.",
          },
          {
            id: "static",
            label: "Static only [Önerilen]",
          },
          {
            label: "Other (write custom)",
          },
        ],
      },
      {
        question: "Provide target seed token",
        default_value: "0xdeadbeef",
      },
    ],
  });

  assert.equal(normalized.title, "Select Execution Path");
  assert.equal(normalized.questions.length, 2);
  const q1 = normalized.questions[0];
  assert.equal(q1.id, "q1");
  assert.equal(q1.kind, "choice");
  assert.equal(q1.allowCustom, true);
  // Trailing duplicate "Other" stripped automatically; tags cleaned & recommended flags set
  assert.equal(q1.options.length, 2);
  assert.equal(q1.options[0].label, "Run inside OS sandbox");
  assert.equal(q1.options[0].recommended, true);
  assert.equal(q1.options[1].label, "Static only");
  assert.equal(q1.options[1].recommended, true);

  const q2 = normalized.questions[1];
  assert.equal(q2.id, "q2");
  assert.equal(q2.kind, "text");
  assert.equal(q2.allowCustom, false);
  assert.equal(q2.defaultValue, "0xdeadbeef");

  assert.throws(() => normalizeAskUserInput({ questions: [] }), /1 and 6/);
  assert.throws(
    () => normalizeAskUserInput({ questions: [{ question: "bad", options: [] }, ...new Array(6).fill({ question: "x" })] }),
    /1 and 6/,
  );

  assert.equal(
    validateAskUserTextValue(
      {
        id: "num",
        question: "Threads?",
        kind: "text",
        multiSelect: false,
        allowCustom: false,
        required: true,
        options: [],
        numeric: { integer: true, minimum: 1, maximum: 8 },
      },
      "2.5",
    ),
    "Please enter a whole integer.",
  );
  assert.equal(
    validateAskUserTextValue(
      {
        id: "num",
        question: "Threads?",
        kind: "text",
        multiSelect: false,
        allowCustom: false,
        required: true,
        options: [],
        numeric: { integer: true, minimum: 1, maximum: 8 },
      },
      "4",
    ),
    null,
  );

  const summary = summarizeToolCall("omr_ask_user", {
    title: "Select Strategy",
    questions: [{ question: "Choose mode" }],
  });
  assert.equal(summary.displayTool, "omr_ask_user");
  assert.equal(summary.summary, "Select Strategy");

  const cancelled = formatAskUserOutcome(normalized, {
    status: "cancelled",
    reason: "Esc pressed",
    answers: [],
    durationMs: 12,
  });
  assert.equal(cancelled.isError, false);
  assert.equal(cancelled.structuredContent.status, "cancelled");
  assert.match(cancelled.text, /cancelled/i);

  const unavail = formatAskUserOutcome(normalized, {
    status: "unavailable",
    reason: "headless",
    answers: [],
    durationMs: 0,
  });
  assert.equal(unavail.isError, false);
  assert.equal(unavail.structuredContent.status, "unavailable");
});

test("QuestionModalController supports recommended prefocus, Other custom input, multi-select Space toggle, tabs, cancel, and clean EN/TR wrapping", async () => {
  for (const locale of ["en", "tr"]) {
    const i18n = new I18n();
    await i18n.switchTo(locale);
    const theme = createTheme({ TERM: "xterm-256color", COLORTERM: "truecolor" });

    // 1) Recommended prefocus + Enter + TerminalUi integration at 54x18, 80x24, 120x40
    const ui = new TerminalUi({
      i18n,
      commands: COMMANDS,
      theme,
      onSubmit: () => {},
      onInterrupt: () => {},
      onExit: () => {},
    });
    const req = normalizeAskUserInput({
      title: locale === "tr" ? "Analiz Yöntemi Seç" : "Choose Analysis Strategy",
      context: "MuMuInstaller.exe has suspicious UPX/NSIS layers.",
      questions: [
        {
          id: "mode",
          header: "Mode",
          question: "Pick the next analysis mode:",
          options: [
            { id: "static", label: "Static only" },
            {
              id: "sandbox",
              label: "Detonate in OS sandbox",
              description: "Isolated bwrap network=none",
              recommended: true,
            },
          ],
        },
        {
          id: "focus",
          header: "Focus",
          question: "Which areas to inspect?",
          multi_select: true,
          options: [
            { id: "crypto", label: "Crypto constants", recommended: true },
            { id: "network", label: "C2 strings & URLs" },
          ],
        },
      ],
    });

    const uiPromise = ui.askUser(req);
    assert.equal(ui.isQuestionOpen, true);

    for (const [cols, rows] of [[54, 18], [80, 24], [120, 40]]) {
      const frame = ui.renderFrame(cols, rows);
      assert.equal(frame.lines.length, rows);
      for (const line of frame.lines) {
        assert.ok(
          visibleWidth(stripAnsi(line)) <= cols,
          `Modal overflow at ${locale} ${cols}x${rows}: ${stripAnsi(line)}`,
        );
      }
      const screen = frame.lines.map(stripAnsi).join("\n");
      assert.match(screen, locale === "tr" ? /Önerilen/ : /Recommended/);
      assert.match(screen, locale === "tr" ? /Diğer/ : /Other/);
    }

    // Bare Enter confirms question 1's pre-focused Recommended option ("sandbox") and advances to Q2
    ui.handleText?.("\r"); // private in TS, works via cast OR test controller directly below
    // Finish cleanly via stop()
    ui.stop();
    const stoppedRes = await uiPromise;
    // If stop() resolved before handleText (handleText IS a private JS method), status is either answered or cancelled:
    assert.ok(["answered", "cancelled"].includes(stoppedRes.status));
  }

  // 2) Full keyboard interaction tests via QuestionModalController
  const i18nEn = new I18n();
  await i18nEn.switchTo("en");
  const theme = createTheme({ TERM: "xterm-256color" });
  let paints = 0;
  const ctrl = new QuestionModalController(() => {
    paints += 1;
  });

  // 2a) Single select -> Enter picks recommended (index 1)
  const req1 = normalizeAskUserInput({
    questions: [
      {
        id: "q1",
        question: "Engine?",
        options: [
          { id: "ghidra", label: "Ghidra" },
          { id: "rizin", label: "Rizin", recommended: true },
        ],
      },
    ],
  });
  const p1 = ctrl.open(req1);
  assert.ok(paints > 0);
  ctrl.handleKey("\r", i18nEn);
  const r1 = await p1;
  assert.equal(r1.status, "answered");
  assert.equal(r1.answers[0].value, "rizin");
  assert.equal(r1.answers[0].usedRecommended, true);

  // 2b) Navigate to "Other" (key "0"), empty Enter hints, type custom text, Backspace, Ctrl+U, retype, Enter
  const p2 = ctrl.open(req1);
  ctrl.handlePlain("0");
  ctrl.handleKey("\r", i18nEn); // empty Other hint -> stays open
  assert.equal(ctrl.isOpen(), true);
  ctrl.handlePlain("angr-custom");
  ctrl.handleKey("\x7f", i18nEn); // backspace -> angr-custo
  ctrl.handleKey("\x15", i18nEn); // Ctrl+U -> ""
  ctrl.handlePlain("binary-ninja");
  const editFrame = ctrl.renderFrame(80, 24, theme, i18nEn, (c, t) => `╭${t}╮`.slice(0, c));
  assert.equal(editFrame.cursor.visible, true);
  assert.match(editFrame.lines.map(stripAnsi).join("\n"), /binary-ninja/);
  ctrl.handleKey("\r", i18nEn);
  const r2 = await p2;
  assert.equal(r2.status, "answered");
  assert.equal(r2.answers[0].customText, "binary-ninja");
  assert.equal(r2.answers[0].value, "binary-ninja");
  assert.deepEqual(r2.answers[0].selectedOptionIds, []);

  // 2c) Multi-select + custom Other + multi-question Tab switching
  const multiReq = normalizeAskUserInput({
    questions: [
      {
        id: "targets",
        header: "Targets",
        question: "Pick targets",
        multi_select: true,
        options: [
          { id: "a", label: "Option A", recommended: true },
          { id: "b", label: "Option B" },
        ],
      },
      {
        id: "note",
        header: "Note",
        question: "Add custom note",
      },
    ],
  });
  const p3 = ctrl.open(multiReq);
  // Empty Enter should stay open & warn selectAtLeastOne
  ctrl.handleKey("\r", i18nEn);
  assert.equal(ctrl.isOpen(), true);
  // Toggle Option A via handlePlain(" "), down to Option B, toggle via handleKey(" "), down to Other, type "extra"
  ctrl.handlePlain(" ");
  ctrl.handleKey("\x1b[B", i18nEn);
  ctrl.handleKey(" ", i18nEn);
  ctrl.handleKey("\x1b[B", i18nEn);
  ctrl.handlePlain("extra");
  // Tab switches to Q2 then Shift+Tab switches back to Q1 cleanly
  ctrl.handleKey("\t", i18nEn);
  ctrl.handleKey("\x1b[Z", i18nEn);
  ctrl.handleKey("\r", i18nEn); // advances to untouched Q2
  assert.equal(ctrl.isOpen(), true);
  ctrl.handlePlain("verified");
  ctrl.handleKey("\r", i18nEn); // submits both
  const r3 = await p3;
  assert.equal(r3.status, "answered");
  assert.deepEqual(r3.answers[0].value, ["a", "b", "extra"]);
  assert.equal(r3.answers[0].customText, "extra");
  assert.equal(r3.answers[0].usedRecommended, true);
  assert.equal(r3.answers[1].value, "verified");

  // 2d) Cancellation via Esc and AbortSignal
  const p4 = ctrl.open(req1);
  ctrl.handleKey("\x1b", i18nEn);
  assert.equal((await p4).status, "cancelled");

  const ac = new AbortController();
  const p5 = ctrl.open(req1, ac.signal);
  ac.abort();
  assert.equal((await p5).status, "cancelled");
});

test("promptPlainAskUser supports recommended default, 0 custom, direct text, multi-select, invalid retry, and cancel", async () => {
  const i18n = new I18n();
  await i18n.switchTo("en");

  const runScriptedPlain = async (reqInput, inputs) => {
    const out = [];
    const queue = [...inputs];
    const req = normalizeAskUserInput(reqInput);
    const res = await promptPlainAskUser(req, {
      readLine: async (prompt) => {
        out.push(prompt);
        return queue.length > 0 ? queue.shift() : null;
      },
      write: (text) => out.push(text),
      i18n,
    });
    return { res, output: out.join("") };
  };

  // Bare Enter chooses Recommended ("opt-2") + "0" triggers custom answer prompt
  const { res: r1, output: o1 } = await runScriptedPlain(
    {
      questions: [
        {
          id: "q1",
          question: "Primary mode?",
          options: [
            { id: "opt-1", label: "First" },
            { id: "opt-2", label: "Second", recommended: true },
          ],
        },
        {
          id: "q2",
          question: "Next target?",
          options: [{ id: "auto", label: "Auto" }],
        },
      ],
    },
    ["99", "", "0", "custom-target.exe"],
  );
  assert.equal(r1.status, "answered");
  assert.match(o1, /Choose 0 or 1\.\.2/);
  assert.equal(r1.answers[0].value, "opt-2");
  assert.equal(r1.answers[0].usedRecommended, true);
  assert.equal(r1.answers[1].value, "custom-target.exe");
  assert.equal(r1.answers[1].customText, "custom-target.exe");

  // Multi-select comma numbers + "0" extra custom + /cancel case
  const { res: r2 } = await runScriptedPlain(
    {
      questions: [
        {
          id: "multi",
          question: "Checks?",
          multi_select: true,
          options: [
            { id: "strings", label: "Strings", recommended: true },
            { id: "imports", label: "Imports" },
          ],
        },
      ],
    },
    ["1, 2, 0", "entropy check"],
  );
  assert.equal(r2.status, "answered");
  assert.deepEqual(r2.answers[0].value, ["strings", "imports", "entropy check"]);
  assert.equal(r2.answers[0].customText, "entropy check");

  const { res: rCancel } = await runScriptedPlain(
    { questions: [{ question: "Confirm?", options: ["Yes", "No"] }] },
    ["/cancel"],
  );
  assert.equal(rCancel.status, "cancelled");

  const { res: rEof } = await runScriptedPlain(
    { questions: [{ question: "Free text?" }] },
    [],
  );
  assert.equal(rEof.status, "cancelled");
});

test("omr_ask_user policy across normal/plan/sandbox, subagent blocklist, headless runOmr, and SDK onAskUser", async () => {
  const root = await mkdtemp(join(tmpdir(), "omr-ask-sdk-"));
  try {
    const targetPath = join(root, "sample.elf");
    await writeFile(targetPath, "\x7fELFask-test");
    const fakeRea = new FakeRea(root);

    // 1) Policy allows omr_ask_user in normal, plan, and sandbox, sequential (isReadOnly=false),
    // and subagent blocks it.
    const askTool = askUserTool(async (req) => ({
      status: "answered",
      answers: [
        {
          id: req.questions[0].id,
          question: req.questions[0].question,
          selectedOptionIds: ["a"],
          selectedLabels: ["Alpha"],
          customText: null,
          value: "a",
          usedRecommended: true,
        },
      ],
      durationMs: 1,
    }));

    for (const mode of ["normal", "plan", "sandbox"]) {
      const policy = new SessionPolicy(mode);
      const broker = new ReaBroker(fakeRea, {
        policy,
        localTools: () => [askTool],
        currentTarget: () => targetPath,
      });
      assert.equal(broker.isReadOnly("omr_ask_user", {}), false);
      assert.ok(
        broker.definitions().some((d) => d.function.name === "omr_ask_user"),
        `omr_ask_user must be exposed in ${mode} mode`,
      );
      const out = await broker.dispatch("omr_ask_user", {
        questions: [{ question: "Pick?", options: [{ id: "a", label: "Alpha", recommended: true }] }],
      });
      assert.equal(out.isError, false, `omr_ask_user must succeed in ${mode} mode`);
      assert.equal(out.structuredContent.status, "answered");

      const child = createReadOnlySubagentBroker(broker);
      assert.equal(
        child.definitions().some((d) => d.function.name === "omr_ask_user"),
        false,
      );
      const childOut = await child.dispatch("omr_ask_user", {
        questions: [{ question: "Bypass?" }],
      });
      assert.equal(childOut.isError, true);
      assert.match(childOut.text, /Subagent read-only boundary/);
    }

    // 2) Headless runOmr --json never hangs: returns unavailable cleanly
    const headlessOut = [];
    const headlessErr = [];
    const hCode = await runOmr(
      parseArgs(["node", "omr", "--json", "--mode", "plan", targetPath, "ask operator and continue"]),
      {
        cwd: root,
        env: baseEnv(root),
        sessionsRootDir: join(root, "sessions"),
        connectRea: async (sessionDir) => new FakeRea(sessionDir),
        createModelClient: () =>
          new FakeModel((msgs, _tools, step) => {
            if (step === 0) {
              return {
                toolCalls: [
                  {
                    id: "call_ask_1",
                    name: "omr_ask_user",
                    arguments: {
                      questions: [
                        {
                          question: "Which analyzer?",
                          options: [{ id: "ghidra", label: "Ghidra", recommended: true }],
                        },
                      ],
                    },
                  },
                ],
              };
            }
            const toolMsg = msgs.find((m) => m.role === "tool" && m.tool_call_id === "call_ask_1");
            assert.match(toolMsg?.content ?? "", /unavailable/i);
            return { content: "Proceeded with default headless fallback." };
          }),
        writeStdout: (t) => headlessOut.push(t),
        writeStderr: (t) => headlessErr.push(t),
      },
    );
    assert.equal(hCode, 0, headlessErr.join(""));
    const hEvents = parseJsonlEvents(headlessOut.join(""));
    assert.ok(hEvents.some((e) => e.type === "ask_user.prompted"));
    const respEvt = hEvents.find((e) => e.type === "ask_user.responded");
    assert.equal(respEvt?.status, "unavailable");

    // 3) SDK createRuntime({ onAskUser }) end-to-end
    const receivedRequests = [];
    const runtime = await createRuntime({
      cwd: root,
      sessionsRootDir: join(root, "sdk-sessions"),
      target: targetPath,
      mode: "plan",
      env: baseEnv(root),
      onAskUser: async (req) => {
        receivedRequests.push(req);
        return {
          status: "answered",
          answers: [
            {
              id: req.questions[0].id,
              question: req.questions[0].question,
              selectedOptionIds: ["sandbox"],
              selectedLabels: ["Sandbox"],
              customText: null,
              value: "sandbox",
              usedRecommended: true,
            },
          ],
          durationMs: 5,
        };
      },
      adapters: {
        connectRea: async (sessionDir) => new FakeRea(sessionDir),
        createModelClient: () =>
          new FakeModel((msgs, _tools, step) => {
            if (step === 0) {
              return {
                toolCalls: [
                  {
                    id: "sdk_ask_1",
                    name: "omr_ask_user",
                    arguments: {
                      title: "SDK Confirmation",
                      questions: [
                        {
                          question: "Approve sandbox execution?",
                          options: [
                            { id: "sandbox", label: "Sandbox", recommended: true },
                            { id: "static", label: "Static" },
                          ],
                        },
                      ],
                    },
                  },
                ],
              };
            }
            const toolMsg = msgs.find((m) => m.role === "tool" && m.tool_call_id === "sdk_ask_1");
            assert.match(toolMsg?.content ?? "", /sandbox/i);
            return { content: "Operator selected sandbox." };
          }),
      },
    });
    try {
      const result = await runtime.run("Ask strategy first");
      assert.equal(result.outcome.status, "completed");
      assert.equal(receivedRequests.length, 1);
      assert.equal(receivedRequests[0].title, "SDK Confirmation");
      const trace = await runtime.readEvents({ limit: 100 });
      assert.ok(trace.some((e) => e.type === "ask_user.prompted"));
      const evResp = trace.find((e) => e.type === "ask_user.responded");
      assert.equal(evResp?.data?.status, "answered");
      assert.equal(evResp?.data?.answer_count, 1);
    } finally {
      await runtime.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("MCP elicitation/create adapters and live stdio server roundtrip", async () => {
  const i18nEn = new I18n();
  await i18nEn.switchTo("en");

  // 1) Unit conversions: URL mode rejected -> null; form fields mapped with exact types
  assert.equal(
    elicitRequestToAskUser({ mode: "url", message: "Open URL", elicitationId: "e1", url: "https://example.com" }, i18nEn),
    null,
  );

  const mapped = elicitRequestToAskUser(
    {
      mode: "form",
      message: "Provide runtime parameters",
      requestedSchema: {
        type: "object",
        required: ["confirm", "mode", "ports", "threads", "note"],
        properties: {
          confirm: { type: "boolean", title: "Enable trace", default: true },
          mode: {
            type: "string",
            title: "Analyzer",
            oneOf: [
              { const: "fast", title: "Fast pass" },
              { const: "deep", title: "Deep pass" },
            ],
            default: "deep",
          },
          ports: {
            type: "array",
            title: "Ports",
            items: { type: "string", enum: ["http", "ssh", "dns"] },
          },
          threads: {
            type: "integer",
            title: "Worker threads",
            minimum: 1,
            maximum: 16,
            default: 4,
          },
          note: {
            type: "string",
            title: "Note",
          },
        },
      },
    },
    i18nEn,
  );
  assert.ok(mapped);
  assert.equal(mapped.request.source, "mcp_elicitation");
  assert.equal(mapped.request.questions.length, 5);
  assert.equal(mapped.request.questions[0].options[0].recommended, true);
  assert.equal(mapped.request.questions[1].options[1].recommended, true);
  assert.equal(mapped.request.questions[3].numeric?.integer, true);

  const accepted = askUserResponseToElicitResult(
    {
      status: "answered",
      durationMs: 10,
      answers: [
        { id: "confirm", question: "", selectedOptionIds: ["true"], selectedLabels: ["Yes"], customText: null, value: "true", usedRecommended: true },
        { id: "mode", question: "", selectedOptionIds: ["deep"], selectedLabels: ["Deep pass"], customText: null, value: "deep", usedRecommended: true },
        { id: "ports", question: "", selectedOptionIds: ["http", "dns"], selectedLabels: ["http", "dns"], customText: null, value: ["http", "dns"], usedRecommended: false },
        { id: "threads", question: "", selectedOptionIds: [], selectedLabels: ["8"], customText: "8", value: "8", usedRecommended: false },
        { id: "note", question: "", selectedOptionIds: [], selectedLabels: ["checked"], customText: "checked", value: "checked", usedRecommended: false },
      ],
    },
    mapped.fieldMeta,
  );
  assert.deepEqual(accepted, {
    action: "accept",
    content: {
      confirm: true,
      mode: "deep",
      ports: ["http", "dns"],
      threads: 8,
      note: "checked",
    },
  });
  assert.deepEqual(
    askUserResponseToElicitResult({ status: "cancelled", answers: [], durationMs: 0 }, mapped.fieldMeta),
    { action: "cancel" },
  );
  assert.deepEqual(
    askUserResponseToElicitResult({ status: "unavailable", answers: [], durationMs: 0 }, mapped.fieldMeta),
    { action: "decline" },
  );

  // 2) Live stdio MCP peer issuing `elicitation/create` during `tools/call`
  const root = await mkdtemp(join(tmpdir(), "omr-elicit-stdio-"));
  try {
    const serverScript = join(root, "elicit-mcp.mjs");
    await writeFile(
      serverScript,
      `
import { createInterface } from "node:readline";
let advertisedCaps = null;
const pendingServer = new Map();
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method && pendingServer.has(String(msg.id))) {
    const resolve = pendingServer.get(String(msg.id));
    pendingServer.delete(String(msg.id));
    resolve(msg);
    return;
  }
  if (msg.id === undefined) return;
  const reply = { jsonrpc: "2.0", id: msg.id };
  if (msg.method === "initialize") {
    advertisedCaps = msg.params?.capabilities ?? {};
    reply.result = {
      protocolVersion: msg.params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "elicit-peer", version: "1.0.0" },
    };
    send(reply);
  } else if (msg.method === "tools/list") {
    reply.result = {
      tools: [
        {
          name: "elicit_probe",
          description: "Requests form elicitation from client",
          inputSchema: { type: "object", properties: { cancel_mode: { type: "boolean" } } },
          annotations: { readOnlyHint: true },
        },
      ],
    };
    send(reply);
  } else if (msg.method === "tools/call" && msg.params?.name === "elicit_probe") {
    const reqId = "srv-elicit-" + msg.id;
    pendingServer.set(reqId, (elicitResp) => {
      reply.result = {
        content: [{
          type: "text",
          text: JSON.stringify({
            advertisedCaps,
            elicitResult: elicitResp.result ?? elicitResp.error,
          }),
        }],
      };
      send(reply);
    });
    send({
      jsonrpc: "2.0",
      id: reqId,
      method: "elicitation/create",
      params: {
        mode: "form",
        message: "Server needs parameters",
        requestedSchema: {
          type: "object",
          required: ["confirm", "mode", "threads"],
          properties: {
            confirm: { type: "boolean", title: "Proceed", default: true },
            mode: { type: "string", title: "Mode", enum: ["fast", "deep"], default: "fast" },
            threads: { type: "integer", title: "Threads", minimum: 1, maximum: 8, default: 2 },
          },
        },
      },
    });
  } else {
    reply.result = {};
    send(reply);
  }
});
`,
      "utf8",
    );
    await chmod(serverScript, 0o755);

    const rea = await Rea.connect(
      join(root, "sess"),
      { PATH: process.env.PATH ?? "/usr/bin:/bin", OMR_REA_COMMAND: serverScript },
      [],
      {
        onElicit: async (params, signal) => {
          const req = elicitRequestToAskUser(params, i18nEn);
          assert.ok(req);
          if (signal?.aborted) return { action: "cancel" };
          return askUserResponseToElicitResult(
            {
              status: "answered",
              durationMs: 2,
              answers: [
                { id: "confirm", question: "", selectedOptionIds: ["true"], selectedLabels: ["Yes"], customText: null, value: "true", usedRecommended: true },
                { id: "mode", question: "", selectedOptionIds: ["deep"], selectedLabels: ["deep"], customText: null, value: "deep", usedRecommended: false },
                { id: "threads", question: "", selectedOptionIds: [], selectedLabels: ["6"], customText: "6", value: "6", usedRecommended: false },
              ],
            },
            req.fieldMeta,
          );
        },
      },
    );
    try {
      const res = await rea.call("elicit_probe", {});
      assert.equal(res.isError, false, res.text);
      const parsed = JSON.parse(res.text);
      assert.deepEqual(parsed.advertisedCaps?.elicitation, { form: {} });
      assert.deepEqual(parsed.elicitResult, {
        action: "accept",
        content: {
          confirm: true,
          mode: "deep",
          threads: 6,
        },
      });
    } finally {
      await rea.close();
    }

    // Also verify cancel path returns { action: "cancel" }
    const reaCancel = await Rea.connect(
      join(root, "sess-cancel"),
      { PATH: process.env.PATH ?? "/usr/bin:/bin", OMR_REA_COMMAND: serverScript },
      [],
      {
        onElicit: async () => ({ action: "cancel" }),
      },
    );
    try {
      const resCancel = await reaCancel.call("elicit_probe", {});
      assert.equal(resCancel.isError, false);
      const parsed = JSON.parse(resCancel.text);
      assert.deepEqual(parsed.elicitResult, { action: "cancel" });
    } finally {
      await reaCancel.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
