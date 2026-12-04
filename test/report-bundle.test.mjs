import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  canonicalJson,
  computeManifestSha256,
  createPortableReportBundle,
  verifyReportBundle,
  writeSessionReportManifest,
} from "../dist/reportBundle.js";
import { createRuntime } from "../dist/sdk.js";
import { FakeModel, FakeRea } from "../dist/testing/fakes.js";

const cli = fileURLToPath(new URL("../bin/omr.js", import.meta.url));
const scratch = async (fn) => {
  const root = await mkdtemp(join(tmpdir(), "omr-report-bundle-"));
  try { await fn(root); } finally { await rm(root, { recursive: true, force: true }); }
};

const usage = {
  total_tokens: 1100, provider_tokens: 1100, estimated_tokens: 0, prompt_tokens: 1000, completion_tokens: 100,
  cached_tokens: 800, cache_write_tokens: 0, actual_cost_usd: 0.0007, estimated_only_cost_usd: 0, total_cost_usd: 0.0007, cache_savings_usd: 0.0002,
};
const EV = `ev_${"a".repeat(64)}`;
const UNK = `unk_${"b".repeat(8)}`;

const makeSession = async (root, targetBytes = "MZ-fixture-binary") => {
  const sessionDir = join(root, "session");
  await mkdir(join(sessionDir, "scripts", ".runs"), { recursive: true });
  await writeFile(join(sessionDir, "plan.json"), '{"goal":"g"}\n');
  await writeFile(join(sessionDir, "plan.md"), "# plan\n");
  await writeFile(join(sessionDir, "task-state.json"), '{"goal":"g","revision":1}\n');
  await writeFile(join(sessionDir, "usage.json"), '{"schema":1}\n');
  await writeFile(join(sessionDir, "journal.jsonl"), '{"a":1}\n');
  await writeFile(join(sessionDir, "evidence-bundle.json"), JSON.stringify({ records: [{ id: EV }] }));
  await writeFile(join(sessionDir, "scripts", "decode.py"), "print('x')\n");
  await writeFile(join(sessionDir, "scripts", ".runs", "run.json"), "{}\n");
  const started = (id, tool, backend) => JSON.stringify({ type: "invocation.started", data: { id, tool, backend } });
  const completed = (id, isError) => JSON.stringify({ type: "invocation.completed", data: { id, result: { isError } } });
  await writeFile(join(sessionDir, "execution.jsonl"), [
    started("1", "open_binary", "rea"), completed("1", false),
    started("2", "omr_run", "local"), completed("2", true),
    started("3", "omr_run", "local"), completed("3", false),
    started("4", "bad_tool", "rea"), JSON.stringify({ type: "invocation.failed", data: { id: "4", reason: "boom" } }),
    started("5", "flaky_tool", "rea"), JSON.stringify({ type: "invocation.uncertain", data: { id: "5", reason: "lost" } }),
    "{not json}",
  ].join("\n"));
  const targetPath = join(root, "sample.bin");
  await writeFile(targetPath, targetBytes);
  const { computeTargetSha256 } = await import("../dist/target.js");
  const sha = await computeTargetSha256(targetPath);
  const meta = {
    omrVersion: "9.9.9", reaVersion: "7.0.0", sessionId: "sess-1", mode: "normal", offline: false,
    targetPath, targetSha256: sha, targetFormat: "PE", model: "fixture", profile: null, usage,
    evidenceIds: [EV, EV], unknownIds: [UNK], generatedAt: "2026-01-01T00:00:00.000Z",
  };
  return { sessionDir, targetPath, sha, meta };
};

const bundleOf = async (root) => {
  const { sessionDir, targetPath, sha, meta } = await makeSession(root);
  const outDir = join(root, "out");
  const result = await createPortableReportBundle({
    outDir, sessionDir, markdown: "# dossier\n", dossier: { protocol: "omr-report/v1", session_id: "sess-1" }, meta,
  });
  return { outDir, targetPath, sha, meta, sessionDir, ...result };
};

describe("Step 4: versioned report manifest and portable offline bundle", () => {
  it("packages relative-path artifacts, a tool chain and a canonical manifest digest without host paths", async () => {
    await scratch(async (root) => {
      const { manifest, manifestPath, outDir } = await bundleOf(root);
      const paths = manifest.artifacts.map((a) => a.path);
      assert.deepEqual(paths, [
        "evidence-bundle.json", "journal.jsonl", "plan.json", "plan.md", "report.json", "report.md", "scripts/decode.py", "task-state.json", "usage.json",
      ]);
      assert.equal(manifest.artifacts.find((a) => a.path === "task-state.json")?.role, "task_state");
      assert.ok(paths.every((p) => !p.startsWith("/") && !p.includes("\\") && !p.includes("..")));
      assert.equal(manifest.schema, "omr-report-manifest/v1");
      assert.equal(manifest.target.name, "sample.bin");
      assert.deepEqual(manifest.evidence_ids, [EV]);
      assert.deepEqual(manifest.tool_chain, [
        { tool: "bad_tool", backend: "rea", count: 1, errors: 1 },
        { tool: "flaky_tool", backend: "rea", count: 1, errors: 1 },
        { tool: "omr_run", backend: "local", count: 2, errors: 1 },
        { tool: "open_binary", backend: "rea", count: 1, errors: 0 },
      ]);
      const text = await readFile(manifestPath, "utf8");
      assert.ok(!text.includes(root), "manifest must not contain absolute host paths");
      const { manifest_sha256, ...body } = JSON.parse(text);
      assert.equal(manifest_sha256, computeManifestSha256(body));
      assert.equal(canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }] }), '{"a":[2,{"c":2,"d":1}],"b":1}');
      const report = JSON.parse(await readFile(join(outDir, "report.json"), "utf8"));
      assert.equal(report.manifest_path, "report-manifest.json");
      assert.ok(!paths.includes(".runs/run.json"));
    });
  });

  it("verifies an untouched bundle offline, with and without the target binary", async () => {
    await scratch(async (root) => {
      const { outDir, targetPath, manifestPath } = await bundleOf(root);
      const plain = await verifyReportBundle(outDir);
      assert.equal(plain.ok, true, JSON.stringify(plain.errors));
      assert.equal(plain.artifacts_checked, 9);
      assert.equal(plain.target_sha256_status, "not_checked");
      assert.equal((await verifyReportBundle(manifestPath)).ok, true);
      const withTarget = await verifyReportBundle(outDir, { targetPath });
      assert.equal(withTarget.ok, true);
      assert.equal(withTarget.target_sha256_status, "matched");
    });
  });

  it("detects a changed artifact, a changed manifest, a missing file, an unsafe path and a different target", async () => {
    await scratch(async (root) => {
      const { outDir, targetPath, manifestPath } = await bundleOf(root);
      await writeFile(join(root, "other.bin"), "different");
      const wrongTarget = await verifyReportBundle(outDir, { targetPath: join(root, "other.bin") });
      assert.equal(wrongTarget.ok, false);
      assert.equal(wrongTarget.target_sha256_status, "mismatch");
      assert.ok(wrongTarget.errors.some((e) => e.code === "target_sha256_mismatch"));

      const original = await readFile(join(outDir, "plan.json"));
      await writeFile(join(outDir, "plan.json"), '{"goal":"X"}\n');
      const tampered = await verifyReportBundle(outDir);
      assert.equal(tampered.ok, false);
      assert.ok(tampered.errors.some((e) => e.code === "artifact_hash_mismatch" && e.detail === "plan.json"));
      await writeFile(join(outDir, "plan.json"), '{"goal":"longer content"}\n');
      assert.ok((await verifyReportBundle(outDir)).errors.some((e) => e.code === "artifact_size_mismatch"));
      await writeFile(join(outDir, "plan.json"), original);
      assert.equal((await verifyReportBundle(outDir)).ok, true);

      await rm(join(outDir, "scripts", "decode.py"));
      assert.ok((await verifyReportBundle(outDir)).errors.some((e) => e.code === "artifact_missing"));
      await writeFile(join(outDir, "scripts", "decode.py"), "print('x')\n");

      const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
      await writeFile(manifestPath, JSON.stringify({ ...manifest, model: "forged" }));
      assert.ok((await verifyReportBundle(outDir)).errors.some((e) => e.code === "manifest_digest_mismatch"));

      const escape = { ...manifest, artifacts: [...manifest.artifacts, { path: "../escape.txt", role: "file", sha256: "0".repeat(64), bytes: 1 }] };
      const { manifest_sha256: _drop, ...body } = escape;
      await writeFile(manifestPath, JSON.stringify({ ...body, manifest_sha256: computeManifestSha256(body) }));
      const unsafe = await verifyReportBundle(outDir);
      assert.ok(unsafe.errors.some((e) => e.code === "unsafe_path"));
      for (const bad of ["/etc/passwd", "C:\\Windows\\x", "a\\b", "a/../b"]) {
        const forged = { ...manifest, artifacts: [{ path: bad, role: "file", sha256: "0".repeat(64), bytes: 1 }] };
        const { manifest_sha256: _d, ...rest } = forged;
        await writeFile(manifestPath, JSON.stringify({ ...rest, manifest_sha256: computeManifestSha256(rest) }));
        assert.ok((await verifyReportBundle(outDir)).errors.some((e) => e.code === "unsafe_path"), bad);
      }
      await writeFile(manifestPath, "{ not json");
      assert.equal((await verifyReportBundle(outDir)).errors[0].code, "manifest_unreadable");
      assert.equal((await verifyReportBundle(join(root, "missing-dir"))).ok, false);
      void targetPath;
    });
  });

  it("warns, without failing integrity, when cited Evidence is not in the packaged bundle", async () => {
    await scratch(async (root) => {
      const { sessionDir, meta } = await makeSession(root);
      await rm(join(sessionDir, "evidence-bundle.json"));
      const out = join(root, "no-evidence");
      await createPortableReportBundle({ outDir: out, sessionDir, markdown: "m", dossier: {}, meta });
      const result = await verifyReportBundle(out);
      assert.equal(result.ok, true);
      assert.ok(result.warnings.some((w) => w.code === "evidence_not_packaged"));
    });
  });

  it("writes a session-directory manifest that indexes only files inside its directory", async () => {
    await scratch(async (root) => {
      const { sessionDir, meta } = await makeSession(root);
      const report = join(sessionDir, "forensic-report.md");
      await writeFile(report, "# r\n");
      const manifest = await writeSessionReportManifest({
        manifestPath: `${report}.manifest.json`, sessionDir, meta, extraFiles: [report, join(root, "sample.bin")],
      });
      const paths = manifest.artifacts.map((a) => a.path);
      assert.ok(paths.includes("forensic-report.md"));
      assert.ok(!paths.some((p) => p.includes("sample.bin")));
      assert.equal((await verifyReportBundle(`${report}.manifest.json`)).ok, true);
    });
  });

  it("/report bundle, /report manifest and /report verify work through the real runtime", async () => {
    await scratch(async (root) => {
      let runtime;
      try {
        const target = join(root, "target.bin");
        await writeFile(target, "runtime-fixture-target");
        runtime = await createRuntime({
          cwd: root, sessionsRootDir: root, target,
          env: { PATH: process.env.PATH, XDG_CONFIG_HOME: root, OMR_MODEL: "gpt-4.1", OPENAI_API_KEY: "fixture" },
          adapters: { connectRea: async (dir) => new FakeRea(dir), createModelClient: () => new FakeModel([{ content: "done" }]) },
        });
        assert.equal((await runtime.run("hello")).outcome.status, "completed");
        const bundleDir = join(root, "portable");
        const made = await runtime.command(`/report bundle ${bundleDir}`);
        assert.equal(made.exitCode, 0, JSON.stringify(made.outcome));
        assert.equal(made.commandResult.format, "bundle");
        assert.match(made.commandResult.manifest_sha256, /^[0-9a-f]{64}$/);
        assert.match(made.commandResult.target_sha256, /^[0-9a-f]{64}$/);
        const verified = await runtime.command(`/report verify ${bundleDir} ${target}`);
        assert.equal(verified.exitCode, 0);
        assert.equal(verified.commandResult.ok, true);
        assert.equal(verified.commandResult.target_sha256_status, "matched");
        const manifest = await runtime.command(`/report manifest ${join(root, "m.json")}`);
        assert.equal(manifest.commandResult.format, "manifest");
        const exported = await runtime.command(`/report json ${join(root, "r.json")}`);
        assert.ok(exported.commandResult.manifest_path.endsWith("r.json.manifest.json"));
        assert.equal((await verifyReportBundle(exported.commandResult.manifest_path)).ok, true);
        await writeFile(join(bundleDir, "report.md"), "tampered");
        const broken = await runtime.command(`/report verify ${bundleDir}`);
        assert.notEqual(broken.exitCode, 0);
        assert.equal(broken.commandResult.ok, false);
      } finally {
        await runtime?.close();
      }
    });
  });

  it("omr /report verify works from the CLI with no REA on PATH and exits non-zero on tampering", async () => {
    await scratch(async (root) => {
      const { outDir, targetPath } = await bundleOf(root);
      const env = {
        PATH: dirname(process.execPath), HOME: root, XDG_CONFIG_HOME: join(root, "xdg"), OMR_SESSIONS_DIR: join(root, "sessions"),
        OMR_NO_UPDATE_CHECK: "1", OMR_LANG: "en",
      };
      const run = (line) => spawnSync(process.execPath, [cli, "--no-model", "--json", line], { env, encoding: "utf8", timeout: 30_000 });
      const ok = run(`/report verify ${outDir} ${targetPath}`);
      assert.equal(ok.status, 0, ok.stdout + ok.stderr);
      const result = ok.stdout.trim().split("\n").map((line) => JSON.parse(line)).find((event) => event.type === "command.result");
      assert.equal(result.payload.ok, true);
      assert.equal(result.payload.target_sha256_status, "matched");
      await writeFile(join(outDir, "report.md"), "tampered");
      const bad = run(`/report verify ${outDir}`);
      assert.notEqual(bad.status, 0);
      assert.match(bad.stdout, /artifact_(?:hash|size)_mismatch/);
    });
  });

  it("refuses bundling into the live session directory and rejects symlink escapes on verify", async () => {
    await scratch(async (root) => {
      const { sessionDir, outDir, meta } = await bundleOf(root);
      await assert.rejects(
        createPortableReportBundle({ outDir: sessionDir, sessionDir, markdown: "m", dossier: {}, meta }),
        /separate from the live session directory/,
      );
      if (process.platform === "win32") return;
      const outside = join(root, "secret.txt");
      await writeFile(outside, "top-secret");
      const outsideDir = join(root, "outside-scripts");
      await mkdir(outsideDir, { recursive: true });
      await writeFile(join(outsideDir, "decode.py"), "print('x')\n");

      await rm(join(outDir, "report.md"));
      try {
        await symlink(outside, join(outDir, "report.md"));
      } catch (error) {
        if (error && error.code === "EPERM") return;
        throw error;
      }
      const symFile = await verifyReportBundle(outDir);
      assert.equal(symFile.ok, false);
      assert.ok(symFile.errors.some((e) => e.code === "unsafe_path" && e.detail.includes("report.md")));

      await rm(join(outDir, "scripts"), { recursive: true });
      await symlink(outsideDir, join(outDir, "scripts"));
      const symDir = await verifyReportBundle(outDir);
      assert.equal(symDir.ok, false);
      assert.ok(symDir.errors.some((e) => e.code === "unsafe_path" && e.detail.includes("scripts/decode.py")));
    });
  });
});
