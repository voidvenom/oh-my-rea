import assert from "node:assert/strict";
import { createServer } from "node:http";
import { describe, it } from "node:test";
import { Agent } from "../dist/agent.js";
import { ModelClient } from "../dist/model.js";
import { extractTextToolCalls } from "../dist/textToolCalls.js";

const sseWrite = (res, chunks) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const chunk of chunks) res.write(`data: ${typeof chunk === "string" ? chunk : JSON.stringify(chunk)}\n\n`);
  res.end();
};
const delta = (d, finish = null) => ({ choices: [{ index: 0, delta: d, finish_reason: finish }] });

const withServer = async (script, fn) => {
  let round = 0;
  const requests = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw || "{}");
      requests.push(body);
      const out = script(round++, body);
      if (typeof out === "function") out(res);
      else sseWrite(res, out);
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try { await fn(server.address().port, requests); }
  finally { server.closeAllConnections?.(); await new Promise((r) => server.close(r)); }
};

const clientAt = (port, timeoutMs = 5000) => new ModelClient({
  providerId: "custom", protocol: "openai-chat", baseUrl: `http://127.0.0.1:${port}`, model: "DeepSeek-V4.1-Flash",
  apiKey: "fixture", apiKeyEnv: "TEST", maxTokens: 1000, temperature: null, maxSteps: 40, timeoutMs,
  capabilities: { contextWindow: 100_000, maxOutputTokens: 1000 },
});

const toolRound = (n, name = "omr_run", finish = "tool_calls") => [
  delta({ reasoning_content: `thinking about step ${n}` }),
  delta({ tool_calls: [{ index: 0, id: `call_${n}`, type: "function", function: { name, arguments: "" } }] }),
  delta({ tool_calls: [{ index: 0, function: { arguments: `{"code":"echo ${n}"` } }] }),
  delta({ tool_calls: [{ index: 0, function: { arguments: "}" } }] }, finish),
  "[DONE]",
];
const finalAnswer = [delta({ reasoning_content: "done thinking" }), delta({ content: "final answer" }, "stop"), "[DONE]"];

const recordingBroker = () => {
  const calls = [];
  return {
    calls,
    definitions: () => [{ type: "function", function: { name: "omr_run", description: "run", parameters: { type: "object" } } }],
    isReadOnly: () => false,
    dispatch: async (name, args) => {
      calls.push({ name, args });
      return { tool: name, text: "ok", isError: false, durationMs: 1, evidenceIds: [] };
    },
  };
};

const known = new Set(["omr_run"]);
const dsml = (body, { bar = "｜", gap = "" } = {}) =>
  `<${bar}DSML${bar}${gap}function_calls>\n<${bar}DSML${bar}${gap}invoke name="omr_run">\n${body}\n</${bar}DSML${bar}${gap}invoke>\n</${bar}DSML${bar}${gap}function_calls>`;
const dsmlParams = (bar = "｜", gap = "") =>
  `<${bar}DSML${bar}${gap}parameter name="code" string="true">import x\nprint(1)</${bar}DSML${bar}${gap}parameter>\n` +
  `<${bar}DSML${bar}${gap}parameter name="network" string="false">true</${bar}DSML${bar}${gap}parameter>\n` +
  `<${bar}DSML${bar}${gap}parameter name="wait_s" string="false">180</${bar}DSML${bar}${gap}parameter>`;

describe("extractTextToolCalls", () => {
  it("parses DSML with typed parameters", () => {
    const found = extractTextToolCalls(`[G] go\n${dsml(dsmlParams())}`, known, "c", { requireTrailing: true });
    assert.ok(found);
    assert.equal(found.format, "dsml");
    assert.equal(found.calls.length, 1);
    assert.equal(found.calls[0].id, "c_0");
    assert.equal(found.calls[0].function.name, "omr_run");
    assert.deepEqual(JSON.parse(found.calls[0].function.arguments), { code: "import x\nprint(1)", network: true, wait_s: 180 });
    assert.equal(found.remaining, "[G] go");
  });

  it("parses DSML with ASCII bars and a space after the bar", () => {
    const found = extractTextToolCalls(dsml(dsmlParams("|", " "), { bar: "|", gap: " " }), known, "c", { requireTrailing: true });
    assert.ok(found);
    assert.equal(found.calls[0].function.name, "omr_run");
  });

  it("rejects unknown tools and trailing prose when required", () => {
    assert.equal(extractTextToolCalls(dsml(dsmlParams()).replace("omr_run", "nope"), known, "c", { requireTrailing: true }), null);
    assert.equal(extractTextToolCalls(`${dsml(dsmlParams())}\nand then more words`, known, "c", { requireTrailing: true }), null);
    assert.ok(extractTextToolCalls(`${dsml(dsmlParams())}\nand then more words`, known, "c", { requireTrailing: false }));
  });

  it("parses legacy DeepSeek markers in both variants", () => {
    const fenced = "<｜tool▁calls▁begin｜><｜tool▁call▁begin｜>function<｜tool▁sep｜>omr_run\n```json\n{\"code\":\"echo 1\"}\n```<｜tool▁call▁end｜><｜tool▁calls▁end｜>";
    const v31 = "<｜tool▁calls▁begin｜><｜tool▁call▁begin｜>omr_run<｜tool▁sep｜>{\"code\":\"echo 2\"}<｜tool▁call▁end｜><｜tool▁calls▁end｜>";
    const a = extractTextToolCalls(fenced, known, "c", { requireTrailing: true });
    const b = extractTextToolCalls(v31, known, "c", { requireTrailing: true });
    assert.deepEqual(JSON.parse(a.calls[0].function.arguments), { code: "echo 1" });
    assert.deepEqual(JSON.parse(b.calls[0].function.arguments), { code: "echo 2" });
    assert.equal(a.format, "deepseek");
  });

  it("parses Hermes <tool_call> blocks", () => {
    const found = extractTextToolCalls('<tool_call>{"name":"omr_run","arguments":{"code":"x"}}</tool_call>', known, "c", { requireTrailing: true });
    assert.ok(found);
    assert.equal(found.format, "hermes");
    assert.deepEqual(JSON.parse(found.calls[0].function.arguments), { code: "x" });
  });

  it("returns null for plain text", () => {
    assert.equal(extractTextToolCalls("just an answer", known, "c", { requireTrailing: true }), null);
    assert.equal(extractTextToolCalls("", known, "c", { requireTrailing: false }), null);
  });
});

describe("agent recovers tool calls and empty responses that would otherwise end the turn", () => {
  it("runs a DSML tool call that arrived inside reasoning with empty content (the reported stall)", async () => {
    const reasoning = `[G] plan\n${dsml(dsmlParams().replace(/import x\nprint\(1\)/, "echo 1").replace(/<｜DSML｜parameter name="network"[^\n]*\n/, ""))}`;
    const round0 = [delta({ reasoning_content: reasoning }), delta({ content: "" }, "stop"), "[DONE]"];
    await withServer((round) => (round === 0 ? round0 : finalAnswer), async (port, requests) => {
      const broker = recordingBroker();
      const turn = await new Agent(clientAt(port), broker, { systemPrompt: "sys", maxSteps: 10 }).run("go");
      assert.equal(turn.status, "completed", `${turn.status} (${turn.finishReason}) ${turn.text}`);
      assert.equal(turn.text, "final answer");
      assert.equal(broker.calls.length, 1);
      assert.equal(broker.calls[0].name, "omr_run");
      assert.deepEqual(broker.calls[0].args, { code: "echo 1", wait_s: 180 });
      const replay = requests.at(-1).messages;
      const assistant = replay.find((m) => m.tool_calls?.length);
      assert.ok(assistant, "assistant tool call is replayed");
      assert.match(assistant.tool_calls[0].id, /^call_text_1/);
      assert.ok(replay.some((m) => m.role === "tool" && m.tool_call_id === assistant.tool_calls[0].id));
    });
  });

  it("runs a DSML tool call that trails the visible content", async () => {
    const round0 = [delta({ content: `doing it:\n${dsml(dsmlParams())}` }, "stop"), "[DONE]"];
    await withServer((round) => (round === 0 ? round0 : finalAnswer), async (port, requests) => {
      const broker = recordingBroker();
      const turn = await new Agent(clientAt(port), broker, { systemPrompt: "sys", maxSteps: 10 }).run("go");
      assert.equal(turn.status, "completed");
      assert.equal(broker.calls.length, 1);
      const assistant = requests.at(-1).messages.find((m) => m.tool_calls?.length);
      assert.equal(assistant.content, "doing it:");
      assert.ok(!JSON.stringify(assistant).includes("DSML"));
    });
  });

  it("does not execute DSML quoted in the middle of a final answer", async () => {
    const answer = `Here is the format:\n${dsml(dsmlParams())}\nThat is how it looks; nothing was run.`;
    await withServer(() => [delta({ content: answer }, "stop"), "[DONE]"], async (port, requests) => {
      const broker = recordingBroker();
      const turn = await new Agent(clientAt(port), broker, { systemPrompt: "sys", maxSteps: 10 }).run("go");
      assert.equal(turn.status, "completed");
      assert.equal(broker.calls.length, 0);
      assert.equal(requests.length, 1);
    });
  });

  it("nudges after an empty response instead of ending the turn", async () => {
    const empty = [delta({ reasoning_content: "hmm" }), delta({ content: "" }, "stop"), "[DONE]"];
    await withServer((round) => (round === 0 ? empty : round === 1 ? toolRound(round) : finalAnswer), async (port, requests) => {
      const turn = await new Agent(clientAt(port), recordingBroker(), { systemPrompt: "sys", maxSteps: 10 }).run("go");
      assert.equal(turn.status, "completed", `${turn.status} (${turn.finishReason})`);
      assert.equal(turn.text, "final answer");
      assert.ok(requests[1].messages.some((m) => m.role === "user" && String(m.content).includes("no visible answer and no tool call")));
    });
  });

  it("nudges after an empty response with no finish_reason", async () => {
    const empty = [delta({ reasoning_content: "x" }), delta({ content: "" }), "[DONE]"];
    await withServer((round) => (round === 0 ? empty : finalAnswer), async (port) => {
      const turn = await new Agent(clientAt(port), recordingBroker(), { systemPrompt: "sys", maxSteps: 10 }).run("go");
      assert.equal(turn.status, "completed", `${turn.status} (${turn.finishReason})`);
      assert.equal(turn.text, "final answer");
    });
  });

  it("says why it stopped after repeated empty responses", async () => {
    const empty = [delta({ reasoning_content: "x" }), delta({ content: "" }, "stop"), "[DONE]"];
    await withServer(() => empty, async (port, requests) => {
      const turn = await new Agent(clientAt(port), recordingBroker(), { systemPrompt: "sys", maxSteps: 10 }).run("go");
      assert.equal(turn.status, "partial");
      assert.equal(turn.finishReason, "empty_response");
      assert.match(turn.text, /continue/);
      assert.equal(requests.length, 4);
    });
  });
});
