import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createTheme, stripAnsi } from "../dist/ansi.js";
import { I18n } from "../dist/i18n/index.js";
import { ModelClient } from "../dist/model.js";
import { estimateDetailedUsageCost, resolveModelCostRates } from "../dist/modelConfig.js";
import { TerminalUi } from "../dist/tui.js";
import { UsageLedger } from "../dist/usage.js";
import { createRuntime } from "../dist/sdk.js";
import { FakeModel, FakeRea } from "../dist/testing/fakes.js";

const scratch = async (fn) => {
  const root = await mkdtemp(join(tmpdir(), "omr-usage-cache-"));
  try { await fn(root); } finally { await rm(root, { recursive: true, force: true }); }
};

const clientAt = (port) => new ModelClient({
  providerId: "custom", protocol: "openai-chat", baseUrl: `http://127.0.0.1:${port}`, model: "fixture",
  apiKey: "fixture", apiKeyEnv: "TEST", maxTokens: 100, temperature: null, maxSteps: 1, timeoutMs: 2000,
  capabilities: { contextWindow: 4096, maxOutputTokens: 100 },
});

const usageFromServer = async (usage) => {
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }], usage })}\n\ndata: [DONE]\n\n`);
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const result = await clientAt(server.address().port).stream([{ role: "user", content: "hi" }], [], undefined, () => {});
    return result.usage;
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
};

describe("Step 5: provider vs estimated tokens and prompt-cache cost", () => {
  it("parses OpenAI, DeepSeek and Anthropic-style cache usage", async () => {
    const openai = await usageFromServer({ prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100, prompt_tokens_details: { cached_tokens: 800 } });
    assert.equal(openai.cached_tokens, 800);
    const deepseek = await usageFromServer({ prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100, prompt_cache_hit_tokens: 640 });
    assert.equal(deepseek.cached_tokens, 640);
    const anthropic = await usageFromServer({ input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 700, cache_creation_input_tokens: 200 });
    assert.equal(anthropic.prompt_tokens, 1000);
    assert.equal(anthropic.cached_tokens, 700);
    assert.equal(anthropic.cache_write_tokens, 200);
  });

  it("tracks, persists and restores provider/prompt/completion/cache counters", async () => {
    await scratch(async (root) => {
      const ledger = new UsageLedger(root);
      const lease = await ledger.reserve("primary", "fixture", 10, 100);
      await ledger.settle(lease.id, { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100, cached_tokens: 800, cache_write_tokens: 50 });
      const second = await ledger.reserve("primary", "fixture", 10, 100);
      await ledger.settle(second.id, null);
      const view = ledger.snapshot();
      assert.equal(view.providerTokens, 1100);
      assert.equal(view.promptTokens, 1000);
      assert.equal(view.completionTokens, 100);
      assert.equal(view.cachedTokens, 800);
      assert.equal(view.cacheWriteTokens, 50);
      assert.ok(view.estimatedTokens > 0);
      assert.equal(view.totalTokens, view.providerTokens + view.estimatedTokens);
      const restored = new UsageLedger(root);
      await restored.initialize();
      assert.deepEqual(
        [restored.snapshot().providerTokens, restored.snapshot().cachedTokens, restored.snapshot().cacheWriteTokens],
        [1100, 800, 50],
      );
    });
  });

  it("clamps impossible cache counts and does not count unbilled attempts as provider usage", async () => {
    await scratch(async (root) => {
      const ledger = new UsageLedger(root);
      const lease = await ledger.reserve("primary", "fixture", 10, 100);
      await ledger.settle(lease.id, { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, cached_tokens: 5000 });
      assert.equal(ledger.snapshot().cachedTokens, 100);
      const unbilled = await ledger.reserve("primary", "fixture", 10, 100);
      await ledger.settle(unbilled.id, null, true);
      assert.equal(ledger.snapshot().providerTokens, 110);
    });
  });

  it("loads a legacy schema-1 usage.json that lacks the new counters", async () => {
    await scratch(async (root) => {
      await writeFile(join(root, "usage.json"), JSON.stringify({
        schema: 1, budgetTokens: null, totalTokens: 900, estimatedTokens: 200, overrunTokens: 0, priorUsageUnknown: false, scopes: { primary: 900 }, reservations: {},
      }));
      const ledger = new UsageLedger(root);
      await ledger.initialize();
      const view = ledger.snapshot();
      assert.equal(view.totalTokens, 900);
      assert.equal(view.providerTokens, 700);
      assert.equal(view.promptTokens, 0);
      assert.equal(view.cachedTokens, 0);
    });
  });

  it("prices provider usage, estimates and prompt-cache savings separately", () => {
    assert.equal(resolveModelCostRates("ollama:qwen3").inputPerMillion, 0);
    const base = { totalTokens: 0, providerTokens: 0, estimatedTokens: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cacheWriteTokens: 0 };
    const local = estimateDetailedUsageCost("ollama:qwen3", { ...base, totalTokens: 5000, providerTokens: 5000, promptTokens: 4000, completionTokens: 1000 });
    assert.equal(local.totalUsd, 0);
    const flash = estimateDetailedUsageCost("deepseek-v4-flash", {
      ...base, totalTokens: 1_100_000, providerTokens: 1_100_000, promptTokens: 1_000_000, completionTokens: 100_000, cachedTokens: 800_000,
    });
    assert.equal(flash.hasProviderBreakdown, true);
    assert.equal(flash.cacheHitRate, 0.8);
    assert.equal(flash.actualUsd, Number(((200_000 * 0.3 + 800_000 * 0.03 + 100_000 * 1.2) / 1_000_000).toFixed(4)));
    assert.equal(flash.cacheSavingsUsd, Number(((800_000 * (0.3 - 0.03)) / 1_000_000).toFixed(4)));
    const sonnet = estimateDetailedUsageCost("claude-sonnet", { ...base, totalTokens: 2_000_000, providerTokens: 1_000_000, estimatedTokens: 1_000_000 });
    assert.equal(sonnet.hasProviderBreakdown, false);
    assert.equal(sonnet.actualUsd, 4.5);
    assert.equal(sonnet.estimatedUsd, 4.5);
    assert.equal(sonnet.totalUsd, 9);
    assert.equal(sonnet.cacheHitRate, null);
    const opus = estimateDetailedUsageCost("claude-opus", { ...base, totalTokens: 1_000_000, providerTokens: 1_000_000, promptTokens: 1_000_000, cachedTokens: 1_000_000 });
    assert.equal(opus.actualUsd, 1.5);
    assert.equal(opus.cacheSavingsUsd, 13.5);
    const mixed = estimateDetailedUsageCost("claude-sonnet", { ...base, totalTokens: 1_100_000, providerTokens: 1_100_000, promptTokens: 100_000, completionTokens: 0 });
    assert.equal(mixed.actualUsd, Number(((100_000 * 3 + 1_000_000 * 4.5) / 1_000_000).toFixed(4)));
  });

  it("/budget reports provider vs estimated tokens, cache hits and savings in text and JSON", async () => {
    await scratch(async (root) => {
      let runtime;
      try {
        runtime = await createRuntime({
          cwd: root, sessionsRootDir: root,
          env: { PATH: process.env.PATH, XDG_CONFIG_HOME: root, OMR_MODEL: "deepseek-v4-flash", OPENAI_API_KEY: "fixture" },
          adapters: {
            connectRea: async (dir) => new FakeRea(dir),
            createModelClient: () => new FakeModel([{
              content: "answer",
              usage: { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100, cached_tokens: 800 },
            }]),
          },
        });
        assert.equal((await runtime.run("hello")).outcome.status, "completed");
        const result = await runtime.command("/budget");
        assert.equal(result.exitCode, 0);
        const payload = result.commandResult;
        assert.equal(payload.provider_tokens, 1100);
        assert.equal(payload.prompt_tokens, 1000);
        assert.equal(payload.completion_tokens, 100);
        assert.equal(payload.cached_tokens, 800);
        assert.equal(payload.cache_hit_rate, 0.8);
        assert.ok(payload.cache_savings_usd >= 0);
        assert.ok(payload.actual_cost_usd > 0);
        assert.equal(payload.estimated_tokens, 0);
        assert.equal(payload.total_tokens, 1100);
        assert.ok("estimated_usd" in payload);
      } finally {
        await runtime?.close();
      }
    });
  });

  it("marks estimated-only usage with ~ and shows the cache row in the HUD", async () => {
    const i18n = new I18n();
    await i18n.switchTo("en");
    const ui = new TerminalUi({ i18n, theme: createTheme({ TERM: "xterm-256color", COLORTERM: "truecolor" }), commands: [], onSubmit() {}, onInterrupt() {}, onExit() {} });
    ui.setStatus({ journal: 1, tokens: 900, estimatedTokens: 900, providerTokens: 0 });
    let text = ui.renderHudSidebar(70, 60).map(stripAnsi).join("\n");
    assert.match(text, /~900 tok/);
    assert.doesNotMatch(text, /cache hit/);
    ui.setStatus({ journal: 1, tokens: 1100, estimatedTokens: 0, providerTokens: 1100, cachedTokens: 800, cacheHitRate: 0.8, cacheSavingsUsd: 0.02 });
    text = ui.renderHudSidebar(70, 60).map(stripAnsi).join("\n");
    assert.doesNotMatch(text, /~1\.1k tok/);
    assert.match(text, /cache hit/);
    assert.match(text, /80%/);
    assert.match(text, /-\$0\.02/);
    ui.setStatus({ cacheSavingsUsd: 0.002 });
    text = ui.renderHudSidebar(70, 60).map(stripAnsi).join("\n");
    assert.match(text, /-\$0\.0020/);
  });
});
